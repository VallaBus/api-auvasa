'use strict';
// A conservative passenger hint, not a headsign. Require exactly A-B-A
// using a verified municipality for every row and the official terminal A.
const norm=s=>typeof s==='string'?s.normalize('NFC').trim().toLocaleUpperCase('es'):'';
function hintsForTrip(rows,municipio){
 const result=new Map(),parts=[],counts=new Map();
 for(const r of rows){
   const name=municipio(r.stop_id),k=norm(name);
   if(!k || !Number.isInteger(r.stop_sequence) || (parts.length&&r.stop_sequence<=parts.at(-1).last))return result;
   counts.set(r.stop_id,(counts.get(r.stop_id)||0)+1);
   if(parts.at(-1)?.k===k)parts.at(-1).last=r.stop_sequence;
   else parts.push({k,name,last:r.stop_sequence});
 }
 if(parts.length!==3||parts[0].k!==parts[2].k||parts[0].k!==norm(rows[0].trip_headsign))return result;
 // A municipality must contain a usable alighting stop (skip conditional pickups).
 if(!rows.some(r=>r.stop_sequence>parts[0].last&&r.stop_sequence<=parts[1].last&&(r.drop_off_type==null||r.drop_off_type===0)))return result;
 for(const r of rows)if(r.stop_sequence<=parts[0].last&&counts.get(r.stop_id)===1&&!norm(r.stop_headsign)&&(r.pickup_type==null||r.pickup_type===0))result.set(r.stop_sequence,parts[1].name);
 return result;
}
function indexHint(db,route,municipio){
 const groups=new Map(),result=new Map(),limit=60000;
 const rows=db.prepare('SELECT st.stop_id,st.stop_sequence,st.stop_headsign,st.pickup_type,st.drop_off_type,t.trip_id,t.trip_headsign FROM trips t JOIN stop_times st ON st.trip_id=t.trip_id WHERE t.route_id=? ORDER BY t.trip_id,st.stop_sequence LIMIT 60001').all(route);
 if(rows.length>limit)return result;
 for(const row of rows){if(!groups.has(row.trip_id))groups.set(row.trip_id,[]);groups.get(row.trip_id).push(row);}
 for(const [id,stops] of groups){const hints=hintsForTrip(stops,municipio);if(hints.size)result.set(id,hints);}
 return result;
}
module.exports={hintsForTrip,indexHint};
