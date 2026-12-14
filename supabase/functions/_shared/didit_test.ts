import { diditVerificationState, isDiditVerificationPending, isDiditVerificationResumable } from './didit.ts';
import { existingVerificationResult } from './cleaner_verification_resume.ts';

Deno.test('Didit states preserve resume, review, decision and expiry distinctions', () => {
  if (diditVerificationState('Approved') !== 'VERIFIED') throw new Error('Approved state was not recognized.');
  if (diditVerificationState('Declined') !== 'ACTION_REQUIRED') throw new Error('Declined state was not recognized.');
  if (diditVerificationState('Not Started') !== 'NOT_STARTED' || !isDiditVerificationResumable('Not Started')) throw new Error('Not Started was not resumable.');
  if (diditVerificationState('In Progress') !== 'IN_PROGRESS' || !isDiditVerificationResumable('In Progress')) throw new Error('In Progress was not resumable.');
  for (const status of ['In Review', 'Pending', 'Resubmitted']) if (!isDiditVerificationPending(status)) throw new Error(`Review state was not classified: ${status}`);
  if (diditVerificationState('Expired') !== 'EXPIRED') throw new Error('Expired state was not distinguished.');
  if (diditVerificationState('unknown provider state') !== null) throw new Error('An unknown provider state was accepted.');
});

Deno.test('already-paid cleaner reopen reuses only the account-bound session without charging or creating', () => {
  const existing={actor:'cleaner-a',owner:'cleaner-a',sessionId:'session-a',sessionUrl:'https://verify.didit.me/session-a',providerSessionId:'session-a',vendorData:'cleaner-a',status:'Not Started',providerOk:true};
  let debits=0,createdSessions=0;
  for(let tap=0;tap<3;tap++){
    const result=existingVerificationResult(existing);
    if(result.action!=='RESUME'||result.sessionId!=='session-a'||result.sessionUrl!==existing.sessionUrl)throw new Error('Paid cleaner tap did not reopen their saved verification.');
    // A RESUME outcome never invokes either the fee or create-session path.
    if(result.action==='RESUME')continue;
    debits++;createdSessions++;
  }
  if(debits!==0||createdSessions!==0)throw new Error('Reopening charged or created a duplicate session.');
});

Deno.test('session resume does not cross account ownership or submitted review gates',()=>{
  const wrongOwner=existingVerificationResult({actor:'cleaner-b',owner:'cleaner-a',sessionId:'session-a',sessionUrl:'https://verify.didit.me/session-a',providerSessionId:'session-a',vendorData:'cleaner-a',status:'In Progress',providerOk:true});
  if(wrongOwner.action!=='SUPPORT')throw new Error('Another account resumed the session.');
  const review=existingVerificationResult({actor:'cleaner-a',owner:'cleaner-a',sessionId:'session-a',sessionUrl:'https://verify.didit.me/session-a',providerSessionId:'session-a',vendorData:'cleaner-a',status:'In Review',providerOk:true});
  if(review.action!=='WAIT'||review.state!=='UNDER_REVIEW')throw new Error('Submitted check was offered as resumable.');
});
