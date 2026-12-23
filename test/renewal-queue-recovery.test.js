import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { enqueueValidatedRenewalRecovery } from '../src/services/renewal-queue-recovery.js';

function fixture(initialState) {
  const renewalId=randomUUID(),jobId=`renewal-recovery-${renewalId}`;
  let state=initialState;
  const calls={get:[],add:[],retry:[]};
  const job={id:jobId,name:'execute-renewal',data:{renewalId},getState:async()=>state,
    retry:async source=>{calls.retry.push(source);assert.equal(state,'failed');state='waiting';}};
  const queue={getJob:async id=>{calls.get.push(id);return state===null?undefined:job;},
    add:async(name,data,options)=>{calls.add.push({name,data,options});state='waiting';return job;}};
  return{renewalId,jobId,job,queue,calls,setState:value=>{state=value;},run:()=>enqueueValidatedRenewalRecovery({queue,renewalId})};
}

test('a pause-exhausted job is retried in place only after the caller revalidates the DB recovery candidate',async()=>{
  const f=fixture('failed');
  // The worker supplies this ID only after recoverPolicyRenewals verifies its
  // confirmed payment, current policy, READY state and zero DB attempts.
  f.job.failedReason='Automações pausadas pelo administrador.';
  f.job.attemptsMade=5;
  assert.deepEqual(await f.run(),{recovered:true,reviewRequired:false,action:'retried'});
  assert.deepEqual(f.calls.get,[f.jobId]);assert.deepEqual(f.calls.retry,['failed']);assert.equal(f.calls.add.length,0);
  assert.deepEqual(await f.run(),{recovered:false,reviewRequired:false,action:'already_pending'});
  assert.equal(f.calls.retry.length,1);assert.equal(f.calls.add.length,0);
});

test('missing queue work is added once with the stable renewal job ID',async()=>{
  const f=fixture(null);
  assert.equal((await f.run()).recovered,true);
  assert.deepEqual(f.calls.add,[{name:'execute-renewal',data:{renewalId:f.renewalId},options:{jobId:f.jobId,attempts:5,
    backoff:{type:'exponential',delay:60_000},removeOnComplete:1000,removeOnFail:2000}}]);
  assert.equal((await f.run()).recovered,false);assert.equal(f.calls.add.length,1);assert.equal(f.calls.retry.length,0);
});

test('active, delayed and waiting queue jobs are left intact; completed jobs require review without a new effect',async()=>{
  for(const state of ['active','waiting','delayed','prioritized','waiting-children','completed','unknown']) {
    const f=fixture(state),result=await f.run();
    assert.equal(result.recovered,false,state);
    assert.equal(result.reviewRequired,['completed','unknown'].includes(state),state);
    assert.equal(f.calls.retry.length,0,state);assert.equal(f.calls.add.length,0,state);
  }
});

test('a concurrent retry cannot duplicate the job or inflate the recovered count',async()=>{
  const f=fixture('failed');
  f.job.retry=async()=>{f.calls.retry.push('raced');f.setState('active');throw Error('JOB_NOT_FAILED_ANYMORE');};
  assert.deepEqual(await f.run(),{recovered:false,reviewRequired:false,action:'already_pending'});
  assert.equal(f.calls.add.length,0);assert.equal(f.calls.retry.length,1);
});

test('a job added by another process between getJob/add is checked and a retained failure is retried',async()=>{
  const f=fixture(null);
  f.queue.add=async(name,data,options)=>{f.calls.add.push({name,data,options});f.setState('failed');return f.job;};
  assert.equal((await f.run()).action,'retried');assert.deepEqual(f.calls.retry,['failed']);
  assert.equal(f.calls.add[0].options.jobId,f.jobId);
});

test('inconsistent queue ownership is not retried or reported as recovered',async()=>{
  const f=fixture('failed');f.job.data.renewalId=randomUUID();
  assert.deepEqual(await f.run(),{recovered:false,reviewRequired:true,action:'inconsistent'});
  assert.equal(f.calls.retry.length,0);assert.equal(f.calls.add.length,0);
});

test('a concurrent creator that already started the job is not counted as a new recovery',async()=>{
  const f=fixture(null);
  f.queue.add=async()=>{f.setState('active');return f.job;};
  assert.deepEqual(await f.run(),{recovered:false,reviewRequired:false,action:'already_pending'});
  assert.equal(f.calls.retry.length,0);
});
