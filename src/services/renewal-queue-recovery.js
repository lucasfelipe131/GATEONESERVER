const pendingStates=new Set(['waiting','delayed','prioritized','waiting-children','paused','active']);
const uuid=value=>typeof value==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);

// Call only with IDs returned by recoverPolicyRenewals. The execution claim
// rechecks the database after delivery; queue state never grants permission.
export async function enqueueValidatedRenewalRecovery({queue,renewalId}) {
  if(!uuid(renewalId))throw new Error('RENEWAL_QUEUE_RECOVERY_INVALID');
  const jobId=`renewal-recovery-${renewalId}`;
  let job=await queue.getJob(jobId),added=false;
  if(!job) {
    job=await queue.add('execute-renewal',{renewalId},{jobId,attempts:5,
      backoff:{type:'exponential',delay:60_000},removeOnComplete:1000,removeOnFail:2000});
    added=true;
  }
  if(!job||job.name!=='execute-renewal'||job.data?.renewalId!==renewalId||String(job.id)!==jobId)
    return{recovered:false,reviewRequired:true,action:'inconsistent'};
  let state=await job.getState();
  if(state==='failed') {
    try {
      await job.retry('failed');
      return{recovered:true,reviewRequired:false,action:'retried'};
    } catch(error) {
      // Another recovery may have retried or started it between getState/retry.
      state=await job.getState();
      if(pendingStates.has(state))return{recovered:false,reviewRequired:false,action:'already_pending'};
      if(state==='completed')return{recovered:false,reviewRequired:true,action:'inconsistent'};
      throw error;
    }
  }
  if(state==='active')return{recovered:false,reviewRequired:false,action:'already_pending'};
  if(pendingStates.has(state))return{recovered:added,reviewRequired:false,action:added?'added':'already_pending'};
  // A completed/unknown queue record beside a READY, zero-attempt DB row is
  // inconsistent. Do not silently create another ID or report it recovered.
  return{recovered:false,reviewRequired:true,action:'inconsistent'};
}
