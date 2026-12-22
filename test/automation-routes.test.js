import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { authorizationFailure,isTrustedMutationOrigin } from '../src/authorization.js';
import { registerAutomationRoutes } from '../src/automation-routes.js';

function fixture(){
  const app=Fastify(),calls=[];
  const protect=(capability,{mutation=false}={})=>async(request,reply)=>{
    const role=request.headers['x-role'];if(!role)return reply.code(401).send({code:'AUTH_REQUIRED'});
    request.user={id:randomUUID(),role};if(mutation&&!isTrustedMutationOrigin(request,'http://localhost'))return reply.code(403).send({code:'ORIGIN_DENIED'});
    const failure=authorizationFailure(request.user,null,capability);if(failure)return reply.code(failure.statusCode).send(failure);
  };
  registerAutomationRoutes(app,{protect,overview:async()=>({agents:[]}),growth:{
    list:async input=>{calls.push(input);return {items:[]};},updateStatus:async input=>{calls.push(input);return {ok:true};}
  }});return {app,calls};
}
test('agents dashboard and lead updates are restricted to administrators and same-origin mutations',async t=>{
  const {app,calls}=fixture();t.after(()=>app.close());const id=randomUUID();
  for(const route of [{method:'GET',url:'/api/admin/agents'},{method:'GET',url:'/api/admin/agents/leads'},
    {method:'POST',url:`/api/admin/agents/leads/${id}/stage`,payload:{stage:'LOST'}}]){
    assert.equal((await app.inject(route)).statusCode,401);
    assert.equal((await app.inject({...route,headers:{'x-role':'operator'}})).statusCode,403);
  }
  assert.equal((await app.inject({method:'POST',url:`/api/admin/agents/leads/${id}/stage`,headers:{'x-role':'admin',origin:'https://other.example'},payload:{stage:'LOST'}})).statusCode,403);
  assert.equal(calls.length,0);
});
test('lead mutation cannot grant consent or request financial actions, and query size is bounded',async t=>{
  const {app,calls}=fixture();t.after(()=>app.close());const id=randomUUID(),headers={'x-role':'admin',origin:'http://localhost'};
  assert.equal((await app.inject({method:'POST',url:`/api/admin/agents/leads/${id}/stage`,headers,payload:{stage:'OPTED_OUT',granted:true}})).statusCode,400);
  assert.equal((await app.inject({url:'/api/admin/agents/leads?limit=1000',headers})).statusCode,400);
  assert.equal(calls.length,0);
  assert.equal((await app.inject({method:'POST',url:`/api/admin/agents/leads/${id}/stage`,headers,payload:{stage:'HUMAN_REQUESTED'}})).statusCode,200);
  assert.equal(calls[0].stage,'HUMAN_REQUESTED');assert.ok(calls[0].actorId);
});
