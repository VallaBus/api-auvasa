const {hintsForTrip,indexHint}=require('../lib/gtfs/circular-hint');
const mk=(id,tt={})=>({stop_id:id,trip_headsign:'A',...tt}),mkrows=(...a)=>a.map((r,i)=>({...r,stop_sequence:i+1})),nom=id=>({a:'A',b:'B',e:'a',n:'New'}[id]);
test.each([
 ['ABA',mkrows(mk('a'),mk('b'),mk('e')),[[1,'B']]],
 ['explicit stop sign',mkrows(mk('a',{stop_headsign:'Centro'}),mk('b'),mk('e')),[]],
 ['short ends at B',mkrows(mk('a'),mk('b')),[]],
 ['pickup forbidden',mkrows(mk('a',{pickup_type:1}),mk('b'),mk('e')),[]],
 ['no alighting',mkrows(mk('a'),mk('b',{drop_off_type:1}),mk('e')),[]],
 ['unknown municipality',mkrows(mk('a'),mk('x'),mk('e')),[]],
 ['multiple via',mkrows(mk('a'),mk('b'),mk('n'),mk('e')),[]],
 ['repeat stop',mkrows(mk('a'),mk('b'),mk('a')),[]],
 ['nonmatching terminal',mkrows(mk('a',{trip_headsign:'Other'}),mk('b'),mk('e')),[]],
])('%s',(_label,rows,expected)=>expect([...hintsForTrip(rows,nom)]).toEqual(expected));
test('route ID passed exactly; oversized result abstains',()=>{
 const all=jest.fn(()=>new Array(60001)),prepare=jest.fn(()=>({all}));
 expect(indexHint({prepare},'EXT:route:exact',nom).size).toBe(0);
 expect(all).toHaveBeenCalledWith('EXT:route:exact');
});
