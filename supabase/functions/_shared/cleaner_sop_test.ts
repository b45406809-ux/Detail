import { cleanerSopAckValid, getCleanerTierScopeOrFallback } from '../../../mobile/utils/cleanerSop.ts';

Deno.test('service guide acknowledgements cover house, car and both selected categories', () => {
  const house = [{ service: 'HOUSE', version: '1.0', acknowledged: true }];
  const car = [{ service: 'CAR', version: '1.0', acknowledged: true }];
  if (!cleanerSopAckValid(['HOUSE'], house) || !cleanerSopAckValid(['CAR'], car)) throw new Error('Single-category acknowledgement failed.');
  if (!cleanerSopAckValid(['HOUSE', 'CAR'], [...house, ...car])) throw new Error('Both-category acknowledgement failed.');
  if (cleanerSopAckValid(['HOUSE', 'CAR'], house)) throw new Error('Missing car acknowledgement was accepted.');
  if (cleanerSopAckValid(['HOUSE'], [{ service: 'HOUSE', version: '0.9', acknowledged: true }])) throw new Error('Old guide version was accepted.');
});

Deno.test('booking scope maps every current house and car tier with safe fallback', () => {
  for (const tier of ['BASIC_HOUSE','SPECIFIC_ROOM','STANDARD_HOUSE','DEEP_HOUSE','EXTERIOR_WASH','FULL_CAR','DEEP_DETAIL']) {
    const result = getCleanerTierScopeOrFallback(tier);
    if (!result.title || !result.included || !result.excluded || !result.checklist.length) throw new Error(`Incomplete mapping: ${tier}`);
  }
  if (!getCleanerTierScopeOrFallback('UNKNOWN').title.includes('Booked service')) throw new Error('Unknown tier did not use safe fallback.');
  if (getCleanerTierScopeOrFallback('SPECIFIC_ROOM').included.includes('entire house')) throw new Error('Specific-room scope expanded to the full house.');
  if (!getCleanerTierScopeOrFallback('EXTERIOR_WASH').excluded.toLowerCase().includes('interior')) throw new Error('Exterior Wash interior exclusion missing.');
});
