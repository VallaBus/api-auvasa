jest.mock('../lib/v2',()=>({
 getBusPositionsForRoute:jest.fn(),getStopPredictionsForRoute:jest.fn(),isAmbiguousTripId:jest.fn(()=>false),
}));
jest.mock('../lib/gtfs/config',()=>({agencies:[{agency_key:'External:fixture',demandUrl:'http://private/interest'}]}));
const express=require('express'),request=require('supertest');
const api=require('../lib/v2'),router=require('../routes/v2');
const app=express().use('/v2',router);
beforeEach(()=>{jest.clearAllMocks();api.getStopPredictionsForRoute.mockResolvedValue({version:1,coverage:[],predictions:[],state:'pending'});api.getBusPositionsForRoute.mockResolvedValue([])});
test('new demand query accepts only exact bounded stop list and forwards old no query unchanged',async()=>{
 const route='/v2/linePredictions/EXT:fixture:route';
 await request(app).get(route).expect(200);expect(api.getStopPredictionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route');
 const res=await request(app).get(route).query({stopIds:'EXT:fixture:s2,EXT:fixture:s1'}).expect(200);
 expect(res.body.state).toBe('pending');expect(api.getStopPredictionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route',['EXT:fixture:s1','EXT:fixture:s2']);
 for(const q of ['','EXT:fixture:a,EXT:fixture:a','foo',Array.from({length:9},(_,i)=>'EXT:x:s'+i).join(',')]){
   await request(app).get(route).query({stopIds:q}).expect(400);
 }
 await request(app).get(route+'?stopIds=EXT:fixture:s1&stopIds=EXT:fixture:s2').expect(400);
 expect(api.getStopPredictionsForRoute).toHaveBeenCalledTimes(2);
});
test('explicit GPS interest only, malformed flag rejected, invalid membership maps to 400',async()=>{
 const route='/v2/linePositions/EXT:fixture:route';
 await request(app).get(route).expect(200);expect(api.getBusPositionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route');
 await request(app).get(route+'?demand=1').expect(200);expect(api.getBusPositionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route',true);
 await request(app).get(route+'?demand=0').expect(400);expect(api.getBusPositionsForRoute).toHaveBeenCalledTimes(2);
 api.getStopPredictionsForRoute.mockResolvedValueOnce({error:'invalid',invalidDemand:true});
 await request(app).get('/v2/linePredictions/19').query({stopIds:'EXT:fixture:s1'}).expect(400);
});
