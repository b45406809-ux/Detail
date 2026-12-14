import { assertEquals } from 'jsr:@std/assert@1';
import { toCleanerBookingSummary } from './cleaner_booking_summary.ts';

Deno.test('cleaner booking preview preserves quote scope without leaking customer data', () => {
  const summary = toCleanerBookingSummary({
    id: 'booking-id',
    customerid: 'customer-id',
    customername: 'Private Customer',
    category: 'HOUSE',
    servicetype: 'Deep clean',
    checklist: { areas: ['Kitchen', 'Living room', 'Alarm code 1234', 7], cleaningTypes: ['DEEP_HOUSE', 'STANDARD_HOUSE'], roomsCount: 3, pets: 'keep private', choices: { condition: 'Very Heavy' }, selections: { 'attention:Kitchen': ['Oven', 'Alarm code 1234'] } },
    description: 'Alarm code 1234',
    location: { lat: -17.82526, lng: 31.03348, address: '123 Private Road' },
    photos: ['private-photo-path'],
    status: 'PENDING',
  });
  assertEquals(summary.customerId, '');
  assertEquals(summary.description, '');
  assertEquals(summary.location, { lat: -17.82526, lng: 31.03348, address: 'Approximate area' });
  assertEquals(summary.checklist, {
    category: 'HOUSE', areas: ['Kitchen', 'Living room'], cleaningTypes: ['Deep House Clean', 'Standard House Clean'],
    condition: 'HEAVY', addOns: [], attentionServices: ['Kitchen: Oven'], propertyType: undefined, propertySize: undefined, areaSize: undefined,
    bedrooms: undefined, bathrooms: undefined, roomsCount: 3, propertySizeSqm: undefined,
    storiesCount: undefined, bathroomsCount: undefined,
  });
  assertEquals(summary.photos, []);
  assertEquals('customername' in summary, false);
});

Deno.test('vehicle booking preview retains vehicle service scope and bounds malformed coordinates', () => {
  const summary = toCleanerBookingSummary({
    id: 'vehicle-booking', category: 'CAR', servicetype: 'Full valet',
    checklist: { vehicleType: 'SUV', cleaningTypes: ['DEEP_DETAIL'], choices: { condition: 'Severe' }, selections: { deepInterior: ['Deep vacuuming'], deepExterior: ['Polishing'], attention: ['Paintwork', 'Hidden location'] }, registrationNumber: 'ABC123' },
    location: { lat: 999, lng: 31 },
  });
  assertEquals(summary.checklist, {
    category: 'CAR', vehicleType: 'SUV', vehicleSize: undefined, seats: undefined, cleaningTypes: ['Deep Detail'], condition: 'VERY_DIRTY',
    exteriorServices: [], interiorServices: [], deepServices: ['Deep vacuuming', 'Polishing', 'Paintwork'], addOns: [], scopeGroups:[{label:'Interior deep detail',items:['Deep vacuuming']},{label:'Exterior deep detail',items:['Polishing']},{label:'Areas requiring extra attention',items:['Paintwork']}], interiorCondition:'Severe', exteriorCondition:'',
  });
  assertEquals(summary.location, { lat: 0, lng: 31, address: 'Approximate area' });
});

Deno.test('Exterior Wash returns only selected included and optional groups, full Select all and safe vehicle details', () => {
  const included=['Exterior body wash','Rinse','Drying','Wheel cleaning','Rim cleaning','Tyre cleaning','Exterior windows','Basic dirt removal','Basic mud removal'];
  const summary=toCleanerBookingSummary({category:'CAR',customerid:'private',description:'private note',location:{address:'secret',lat:1,lng:2},photos:['secret'],checklist:{packageId:'EXTERIOR_WASH',selections:{included,additions:['Wax','Engine bay cleaning','unchecked']},choices:{vehicleType:'SUV',vehicleSize:'Large',condition:'Heavy',exteriorCondition:'Severe',seats:'5'},cleaningTypes:['EXTERIOR_WASH']}});
  assertEquals(summary.checklist.scopeGroups,[{label:'Included',items:included},{label:'Optional additions',items:['Wax','Engine bay cleaning']}]);
  assertEquals(summary.checklist.vehicleSize,'Large'); assertEquals(summary.checklist.seats,'5');
  assertEquals(summary.checklist.condition,'VERY_DIRTY'); assertEquals(summary.checklist.interiorCondition,'Heavy'); assertEquals(summary.checklist.exteriorCondition,'Severe');
  assertEquals(summary.description,''); assertEquals(summary.location.address,'Approximate area'); assertEquals(summary.photos,[]);
});

Deno.test('Full Car Clean keeps selected exterior, interior and additions in distinct catalog groups', () => {
  const summary=toCleanerBookingSummary({category:'CAR',checklist:{cleaningTypes:['FULL_CAR'],choices:{vehicleType:'Sedan',vehicleSize:'Medium',seats:'4',condition:'Normal'},selections:{exterior:['Full body wash','Rinse'],interior:['Full vacuum','Dashboard'],additions:['Pet hair removal','Wax','unchecked']}}});
  assertEquals(summary.checklist.scopeGroups,[{label:'Exterior',items:['Full body wash','Rinse']},{label:'Interior',items:['Full vacuum','Dashboard']},{label:'Optional additions',items:['Pet hair removal','Wax']}]);
  assertEquals(summary.checklist.condition,'AVERAGE');
});

Deno.test('Deep Detail preserves Select all without truncation and separates interior, exterior and attention', () => {
  const interior=['Deep vacuuming','Deep seat cleaning','Carpet cleaning','Floor mat deep cleaning','Dashboard detailing','Centre-console detailing','Door-panel detailing','Air-vent cleaning','Crevice cleaning','Boot/trunk deep cleaning','Stain treatment','Odour treatment','Pet-hair removal','Detailed interior glass cleaning'];
  const summary=toCleanerBookingSummary({category:'CAR',customerid:'private',checklist:{cleaningTypes:['DEEP_DETAIL'],choices:{vehicleType:'Truck',vehicleSize:'Extra Large',seats:'7+',condition:'Heavy',exteriorCondition:'Severe'},selections:{deepInterior:interior,deepExterior:['Detailed exterior wash','Polishing'],attention:['Seats','Engine bay','secret']}}});
  assertEquals(summary.checklist.scopeGroups,[{label:'Interior deep detail',items:interior},{label:'Exterior deep detail',items:['Detailed exterior wash','Polishing']},{label:'Areas requiring extra attention',items:['Seats','Engine bay']}]);
  assertEquals(summary.checklist.interiorCondition,'Heavy'); assertEquals(summary.checklist.exteriorCondition,'Severe');
  assertEquals('customername' in summary,false); assertEquals(summary.customerId,'');
});

Deno.test('older car bookings retain validated legacy scope and do not fabricate unchecked tasks', () => {
  const summary=toCleanerBookingSummary({category:'CAR',checklist:{cleaningTypes:['EXTERIOR_WASH'],exteriorServices:['Rinse','private'],condition:'Light'}});
  assertEquals(summary.checklist.scopeGroups,[{label:'Included',items:['Rinse']}]);
  assertEquals(summary.checklist.deepServices,[]); assertEquals(summary.checklist.interiorServices,[]);
});
