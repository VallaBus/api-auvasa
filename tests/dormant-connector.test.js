const Database=require('better-sqlite3');
const {isDormantConnector,baselineDatabaseUsable}=require('../lib/gtfs/dormant-connector');
test('only no configuration, selector or active external feed is dormant',()=>{
 const empty={agencies:[{agency_key:'AUVASA'},{agency_key:'LaRegional'}]};
 expect(isDormantConnector(empty,false,new Set())).toBe(true);
 expect(isDormantConnector(empty,true,new Set())).toBe(false);
 expect(isDormantConnector(empty,false,new Set(['External:x']))).toBe(false);
 expect(isDormantConnector({agencies:[...empty.agencies,{agency_key:'External:x'}]},false,new Set())).toBe(false);
});
test('structural baseline availability, no requirement to run today service, no external remnants',()=>{
 const db=new Database(':memory:');
 try{
  expect(baselineDatabaseUsable(db)).toBe(false);
  db.exec("CREATE TABLE stops(stop_id TEXT);CREATE TABLE trips(trip_id TEXT);CREATE TABLE routes(route_id TEXT,agency_id TEXT);CREATE TABLE stop_times(trip_id TEXT);CREATE TABLE calendar_dates(service_id TEXT,date INTEGER);"+
   "INSERT INTO stops VALUES('S');INSERT INTO trips VALUES('T');INSERT INTO routes VALUES('R','A');INSERT INTO stop_times VALUES('T');INSERT INTO calendar_dates VALUES('SVC',20280101);");
  expect(baselineDatabaseUsable(db)).toBe(true);
  db.exec("INSERT INTO routes VALUES('EXT:x:R','EXT:x:A');");
  expect(baselineDatabaseUsable(db)).toBe(false);
  db.exec("DELETE FROM routes WHERE route_id LIKE 'EXT:%';DELETE FROM calendar_dates;");
  expect(baselineDatabaseUsable(db)).toBe(false);
 }finally{db.close();}
});
