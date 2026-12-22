import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { migrateDatabase } from '../src/migrations.js';
import { registerPublicCatalogRoutes, assertPublicLeadIsNew, assertReviewedPublicPlan } from '../src/public-catalog-routes.js';

function adapter(pg) {
  const client=handle=>({query:async(sql,params)=>{
    const result=!params&&/;\s*\S/.test(sql.trim().replace(/;$/,''))?(await handle.exec(sql)).at(-1):await handle.query(sql,params);
    return {...result,rowCount:result.rowCount??result.affectedRows??result.rows.length};
  }});
  return {...client(pg),transaction:fn=>pg.transaction(tx=>fn(client(tx)))};
}

test('public catalogue and existing-account guard use real isolated PostgreSQL without exposing account fields',async t=>{
  const pg=new PGlite({extensions:{pgcrypto}}),db=adapter(pg),app=Fastify();
  try {
    await migrateDatabase(db);
    await db.query(`INSERT INTO plans(code,name,duration_months,price_cents,active,sort_order,description) VALUES
      ('monthly','Mensal atual',1,7360,true,0,'business description'),
      ('annual','Anual atual',12,99900,true,1,'business description'),
      ('quarterly','Descontinuado',3,10000,false,2,'not available'),
      ('partner-secret','Parceiro interno',1,100,true,3,'do not expose')`);
    registerPublicCatalogRoutes(app,{db});
    await t.test('only active supported plans and bounded public fields appear, with legacy aliases preserved',async()=>{
      const response=await app.inject({method:'GET',url:'/api/public/plans'});
      assert.equal(response.statusCode,200);assert.equal(response.headers['cache-control'],'no-store');
      const body=response.json();assert.deepEqual(body.plans.map(plan=>plan.code),['monthly','annual']);
      assert.deepEqual(body.plans[0],{code:'monthly',name:'Mensal atual',priceCents:7360,durationMonths:1,price_cents:7360,duration_months:1});
      assert.ok(!response.body.includes('description'));assert.ok(!response.body.includes('plan_id'));assert.ok(!response.body.includes('partner-secret'));
      await db.query("UPDATE plans SET price_cents=8123 WHERE code='monthly'");
      assert.equal((await app.inject({method:'GET',url:'/api/public/plans'})).json().plans[0].priceCents,8123);
    });
    await t.test('reviewed price and duration bind to the active PostgreSQL row before any account or charge write',async()=>{
      const plan=(await db.query("SELECT * FROM plans WHERE code='monthly'")).rows[0];
      const reviewed={expectedPriceCents:plan.price_cents,expectedDurationMonths:plan.duration_months};
      const before=await db.query('SELECT (SELECT count(*)::int FROM customers) AS customers,(SELECT count(*)::int FROM charges) AS charges');
      assert.equal(assertReviewedPublicPlan(plan,reviewed),plan);
      for(const input of [undefined,null,{}, {expectedPriceCents:plan.price_cents},
        {...reviewed,expectedPriceCents:plan.price_cents-100},
        {...reviewed,expectedDurationMonths:plan.duration_months+1},
        {...reviewed,expectedPriceCents:String(plan.price_cents)}]) {
        assert.throws(()=>assertReviewedPublicPlan(plan,input),{code:'PUBLIC_CATALOG_CHANGED',statusCode:409});
      }
      for(const unavailable of [null,undefined,{...plan,active:false},{...plan,active:undefined},
        {...plan,price_cents:0},{...plan,price_cents:-1},{...plan,duration_months:0},
        {...plan,price_cents:plan.price_cents+1},{...plan,duration_months:plan.duration_months+1}]) {
        assert.throws(()=>assertReviewedPublicPlan(unavailable,reviewed),{code:'PUBLIC_CATALOG_CHANGED',statusCode:409});
      }
      assert.deepEqual((await db.query("SELECT * FROM plans WHERE code='monthly'")).rows[0],plan);
      assert.deepEqual((await db.query('SELECT (SELECT count(*)::int FROM customers) AS customers,(SELECT count(*)::int FROM charges) AS charges')).rows,before.rows);
    });
    await t.test('existing account aliases are refused without altering name, email, login or contact choices',async()=>{
      const id=randomUUID();await db.query(`INSERT INTO customers(id,name,email,whatsapp_e164,bitpanel_reference,status,consent_contact)
        VALUES($1,'Pessoa existente','existing@example.test','551199994321','existing-login','active',false)`,[id]);
      const before=(await db.query('SELECT * FROM customers WHERE id=$1',[id])).rows[0];
      for(const phone of ['5511999994321','+55 (11) 99999-4321','11999994321']) {
        await assert.rejects(db.transaction(client=>assertPublicLeadIsNew(client,phone)),{code:'PUBLIC_CUSTOMER_EXISTS',statusCode:409});
      }
      assert.deepEqual((await db.query('SELECT * FROM customers WHERE id=$1',[id])).rows[0],before);
      assert.equal((await db.query('SELECT count(*)::int AS count FROM subscriptions')).rows[0].count,0);
    });
    await t.test('a new phone is normalized and an invalid one is refused',async()=>{
      assert.equal(await db.transaction(client=>assertPublicLeadIsNew(client,'(11) 98888-7001')),'5511988887001');
      await assert.rejects(db.transaction(client=>assertPublicLeadIsNew(client,'no number')),{code:'PUBLIC_PHONE_INVALID',statusCode:400});
      assert.equal((await db.query('SELECT count(*)::int AS count FROM customers')).rows[0].count,1);
    });
  } finally {await app.close();await pg.close();}
});

test('public catalogue failure is a generic unavailable response, without database error details',async()=>{
  const app=Fastify();registerPublicCatalogRoutes(app,{db:{query:async()=>{throw new Error('synthetic secret database connection');}}});
  try {
    const result=await app.inject('/api/public/plans');assert.equal(result.statusCode,503);
    assert.match(result.json().error,/consultar os planos/);assert.doesNotMatch(result.body,/synthetic|database|secret/);
  } finally {await app.close();}
});
