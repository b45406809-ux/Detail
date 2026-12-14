import { diditVerificationState, isDiditVerificationResumable } from './didit.ts';

export type ExistingVerificationResult = { action:'RESUME'; sessionUrl:string; sessionId:string; state:'NOT_STARTED'|'IN_PROGRESS' } | { action:'WAIT'; state:'UNDER_REVIEW'|'VERIFIED'|'ACTION_REQUIRED'|'EXPIRED' } | { action:'SUPPORT'; state:'UNAVAILABLE' };

export function existingVerificationResult(input:{actor:string;owner:string;sessionId?:string|null;sessionUrl?:string|null;providerSessionId?:string;vendorData?:string|null;status?:unknown;providerOk?:boolean}):ExistingVerificationResult {
  if (!input.sessionId || input.providerOk!==true || input.providerSessionId!==input.sessionId || (input.vendorData!=null&&input.vendorData!==input.actor) || input.owner!==input.actor) return {action:'SUPPORT',state:'UNAVAILABLE'};
  const state=diditVerificationState(input.status);
  if (!state) return {action:'SUPPORT',state:'UNAVAILABLE'};
  if (isDiditVerificationResumable(input.status)) {
    if (!input.sessionUrl) return {action:'SUPPORT',state:'UNAVAILABLE'};
    return {action:'RESUME',sessionUrl:input.sessionUrl,sessionId:input.sessionId,state:state as 'NOT_STARTED'|'IN_PROGRESS'};
  }
  if (state==='UNDER_REVIEW'||state==='VERIFIED'||state==='ACTION_REQUIRED'||state==='EXPIRED') return {action:'WAIT',state};
  return {action:'SUPPORT',state:'UNAVAILABLE'};
}
