const {serviceDateKey,serviceStart,gtfsEpoch,gtfsDateTime,uniqueServiceDate,minutesFromEpoch}=require('../lib/gtfs/service-time');

test('GTFS noon minus twelve elapsed hours across both Madrid DST changes',()=>{
  const cases=[
    ['20270328','01:10:00','2027-03-27T23:10:00Z'],
    ['20270328','02:50:00','2027-03-28T00:50:00Z'],
    ['20270328','03:10:00','2027-03-28T01:10:00Z'],
    ['20270327','27:00:00','2027-03-28T02:00:00Z'],
    ['20271031','00:10:00','2027-10-30T23:10:00Z'],
    ['20271031','01:50:00','2027-10-31T00:50:00Z'],
    ['20271031','02:10:00','2027-10-31T01:10:00Z'],
    ['20271030','24:10:00','2027-10-30T22:10:00Z'],
    ['20271030','27:30:00','2027-10-31T01:30:00Z'],
    // Autumn anchor still reaches the next civil midnight at elapsed 24h.
    ['20271031','23:30:00','2027-10-31T22:30:00Z'],
    ['20270115','24:10:00','2027-01-15T23:10:00Z'],
    ['20270701','12:00:00','2027-07-01T10:00:00Z'],
  ];
  for(const [date,time,iso] of cases){
    expect(gtfsEpoch(time,date)).toBe(Date.parse(iso));
    expect(Date.parse(gtfsDateTime(time,date))).toBe(Date.parse(iso));
  }
  expect(serviceStart('20270328')).toBe(Date.parse('2027-03-27T22:00:00Z'));
  expect(serviceStart('20271031')).toBe(Date.parse('2027-10-30T23:00:00Z'));
  expect(gtfsDateTime('23:30:00','20271031')).toBe('2027-10-31T23:30:00+01:00');
  expect(minutesFromEpoch(Date.parse('2027-03-28T01:10:00Z'),Date.parse('2027-03-28T00:50:00Z'))).toBe(20);
});

test('date and duration fail closed, never guess a service day',()=>{
  for(const d of ['20270229','20271301','2-0-2-7-0-1-0-1','abc',''])expect(serviceDateKey(d)).toBeNull();
  expect(serviceDateKey('2027-03-28')).toBe('20270328');
  expect(serviceDateKey(undefined,Date.parse('2027-03-27T23:10:00Z'))).toBe('20270328');
  for(const t of ['00:60:00','-1:00:00','','1:2:00',null])expect(gtfsEpoch(t,'20270328')).toBeNull();
  expect(gtfsEpoch('01:00:00',undefined)).toBeNull();
});

test('one exact service calendar date is proof; cancel, recurring and ambiguous abstain',()=>{
  const id='EXT:x:20271031-previous';const row={service_id:id,date:20271030,exception_type:1};
  expect(uniqueServiceDate(id,[row],[])).toBe('20271030');
  for(const dates of [[],[{...row,exception_type:2}],[{...row,date:null}],[row,{...row,date:20271031}],[row,{...row,exception_type:2}],[{...row,service_id:'other'}]])expect(uniqueServiceDate(id,dates,[])).toBeNull();
  expect(uniqueServiceDate(id,[row],[{service_id:id}])).toBeNull();
});
