jest.mock('../lib/v2',()=>({
 getBusPositionsForRoute:jest.fn(),getStopPredictionsForRoute:jest.fn(),isAmbiguousTripId:jest.fn(()=>false),
}));
jest.mock('../lib/gtfs/config',()=>({agencies:[{agency_key:'External:fixture',demandUrl:'http://private/interest',demandShapePositions:true}]}));
const express=require('express'),request=require('supertest');
const api=require('../lib/v2'),router=require('../routes/v2');
const app=express().use('/v2',router);
let server;
beforeAll(()=>new Promise(resolve=>{server=app.listen(0,'127.0.0.1',resolve)}));
afterAll(()=>new Promise(resolve=>server?.close(resolve)));
beforeEach(()=>{jest.clearAllMocks();api.getStopPredictionsForRoute.mockResolvedValue({version:1,coverage:[],predictions:[],state:'pending'});api.getBusPositionsForRoute.mockResolvedValue([])});
test('new demand query accepts only exact bounded stop list and forwards old no query unchanged',async()=>{
 const route='/v2/linePredictions/EXT:fixture:route';
 await request(server).get(route).expect(200);expect(api.getStopPredictionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route');
 const res=await request(server).get(route).query({stopIds:'EXT:fixture:s2,EXT:fixture:s1'}).expect(200);
 expect(res.body.state).toBe('pending');expect(api.getStopPredictionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route',['EXT:fixture:s1','EXT:fixture:s2']);
 for(const q of ['','EXT:fixture:a,EXT:fixture:a','foo',Array.from({length:9},(_,i)=>'EXT:x:s'+i).join(',')]){
   await request(server).get(route).query({stopIds:q}).expect(400);
 }
 await request(server).get(route+'?stopIds=EXT:fixture:s1&stopIds=EXT:fixture:s2').expect(400);
 expect(api.getStopPredictionsForRoute).toHaveBeenCalledTimes(2);
});
test('explicit GPS interest only, malformed flag rejected, invalid membership maps to 400',async()=>{
 const route='/v2/linePositions/EXT:fixture:route';
 await request(server).get(route).expect(200);expect(api.getBusPositionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route');
 await request(server).get(route+'?demand=1').expect(200);expect(api.getBusPositionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route',true);
 await request(server).get(route+'?demand=0').expect(400);expect(api.getBusPositionsForRoute).toHaveBeenCalledTimes(2);
 api.getStopPredictionsForRoute.mockResolvedValueOnce({error:'invalid',invalidDemand:true});
 await request(server).get('/v2/linePredictions/19').query({stopIds:'EXT:fixture:s1'}).expect(400);
});

test('optional shape-scoped GPS envelope is separate and validates query before dispatch',async()=>{
 const path='/v2/linePositions/EXT:fixture:route';
 const envelope={version:1,state:'pending',positions:[],coverage:[]};
 api.getBusPositionsForRoute.mockResolvedValue(envelope);
 const query={shapeId:'EXT:fixture:shape',demand:'1'};
 expect((await request(server).get(path).query(query).expect(200)).body).toEqual(envelope);
 expect(api.getBusPositionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route',true,'EXT:fixture:shape');
 await request(server).get(path).query({shapeId:'EXT:fixture:shape'}).expect(200);
 expect(api.getBusPositionsForRoute).toHaveBeenLastCalledWith('EXT:fixture:route',false,'EXT:fixture:shape');
 for(const q of ['', 'shape', 'EXT:fixture:bad shape'])await request(server).get(path).query({shapeId:q,demand:'1'}).expect(400);
 await request(server).get(path+'?shapeId=EXT:fixture:s1&shapeId=EXT:fixture:s2').expect(400);
 expect(api.getBusPositionsForRoute).toHaveBeenCalledTimes(2);
 api.getBusPositionsForRoute.mockResolvedValue({invalidDemand:true,error:'invalid'});
 await request(server).get('/v2/linePositions/19').query(query).expect(400);
});
