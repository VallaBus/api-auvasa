const fs = require('fs');
const Module = require('module');
const path = require('path');
const express = require('express');
const request = require('supertest');
jest.mock('../lib/v2',()=>({getLineas:jest.fn(),isAmbiguousTripId:jest.fn(()=>false)}));
const apiV2 = require('../lib/v2');
const router = require('../routes/v2');

const aliasConfig = {version:1,feedKey:'fixture',stops:[],routes:[
  {target:{id:'laguna12',agencyId:'V057',code:'M12'},legacy:[{id:'L01',agencyId:'ECSA',code:'L01'}]},
  {target:{id:'laguna13',agencyId:'V057',code:'M13'},legacy:[{id:'L02',agencyId:'ECSA',code:'L02'}]},
]};
const row = (route_id,agency_id,route_short_name,route_color='188b6f',route_text_color='ffffff',route_long_name='') =>
  ({route_id,agency_id,route_short_name,route_color,route_text_color,route_long_name});
const legacy = [row('L01','ECSA','L01'),row('L02','ECSA','L02'),row('1','101','1',null,'invalid')];
const replacements = [row('EXT:fixture:laguna12','EXT:fixture:V057','M12'),row('EXT:fixture:laguna13','EXT:fixture:V057','M13'),row('EXT:fixture:renedo13','EXT:fixture:V159','M13','847418','000000','Renedo')];

function loadWithGtfs(mock,active=true) {
  const filename=path.resolve(__dirname,'../lib/gtfs/index.js');
  const compiled=new Module(filename,module);compiled.filename=filename;compiled.paths=Module._nodeModulePaths(path.dirname(filename));
  const source=fs.readFileSync(filename,'utf8').replace('const migrationAliases = loadMigrationAliases();',`const migrationAliases = loadMigrationAliases(${JSON.stringify(JSON.stringify(aliasConfig))});`);
  compiled._compile(source+`
module.exports.qaInject=(value,keys)=>{gtfs=value;activeExternalKeys=keys;setStaticReady(true);};
module.exports.qaSwap=coordinateImport;
module.exports.qaReady=setStaticReady;
`,filename);
  compiled.exports.qaInject(mock,new Set(active?['External:fixture']:[]));
  return compiled.exports;
}

test('static catalogue selects exact aliases and retains repeated short codes and normalized colors, no RT',async()=>{
  const mock={getRoutes:jest.fn(async()=>[...legacy,...replacements,replacements[0]]),
    getTrips:jest.fn(),getStops:jest.fn(),getVehiclePositions:jest.fn(),getTripUpdates:jest.fn()};
  const api=loadWithGtfs(mock);
  const a=await api.gtfsGetRoutes();
  expect(a).toEqual([
    {lineaId:'1',linea:'1',codigoPublico:'1',operador:'101',nombreLinea:'1',colorLinea:null,colorTexto:null},
    {lineaId:'EXT:fixture:laguna12',linea:'L01',codigoPublico:'M12',operador:'EXT:fixture:V057',nombreLinea:'M12',aliasesLinea:['L01'],colorLinea:'#188B6F',colorTexto:'#FFFFFF'},
    {lineaId:'EXT:fixture:laguna13',linea:'L02',codigoPublico:'M13',operador:'EXT:fixture:V057',nombreLinea:'M13',aliasesLinea:['L02'],colorLinea:'#188B6F',colorTexto:'#FFFFFF'},
    {lineaId:'EXT:fixture:renedo13',linea:'M13',codigoPublico:'M13',operador:'EXT:fixture:V159',nombreLinea:'Renedo',colorLinea:'#847418',colorTexto:'#000000'},
  ]);
  expect(mock.getTrips).not.toHaveBeenCalled();expect(mock.getStops).not.toHaveBeenCalled();
  expect(mock.getVehiclePositions).not.toHaveBeenCalled();expect(mock.getTripUpdates).not.toHaveBeenCalled();
  const dormant=loadWithGtfs({getRoutes:()=>[...legacy,{route_id:'long',route_long_name:'Nombre'}]},false);
  const dormantRows=await dormant.gtfsGetRoutes();
  expect(dormantRows.map(x=>x.lineaId)).toEqual(['1','L01','L02','long']);
  expect(dormantRows.at(-1)).toEqual({lineaId:'long',linea:'Nombre',codigoPublico:null,operador:null,nombreLinea:'Nombre',colorLinea:null,colorTexto:null});
});

test('one stable read, cloned outputs and correct refresh after swap; failed import cannot serve stale memo',async()=>{
  let rows=legacy;
  const mock={getRoutes:jest.fn(async()=>rows)};
  const api=loadWithGtfs(mock,false);
  const [a,b]=await Promise.all([api.gtfsGetRoutes(),api.gtfsGetRoutes()]);
  expect(mock.getRoutes).toHaveBeenCalledTimes(1);expect(a).toEqual(b);
  a[0].linea='mutated';expect((await api.gtfsGetRoutes())[0].linea).toBe('1');
  await api.qaSwap(async()=>{rows=[row('2','101','2')];});
  expect((await api.gtfsGetRoutes()).map(x=>x.lineaId)).toEqual(['2']);
  expect(mock.getRoutes).toHaveBeenCalledTimes(2);
  await expect(api.qaSwap(async()=>{throw Object.assign(Error('import failed'),{gtfsUnavailable:true});})).rejects.toThrow('import failed');
  await expect(api.gtfsGetRoutes()).rejects.toThrow('GTFS database unavailable');
});

test('route responds 200, known unavailable errors are no-store 503; other errors forwarded',async()=>{
 const app=express().use('/v2',router).use((err,req,res,next)=>res.status(500).json({error:err.message}));
 apiV2.getLineas.mockResolvedValueOnce([{lineaId:'1'}]);await request(app).get('/v2/lineas').expect('Cache-Control','no-store').expect(200,[{lineaId:'1'}]);
 for(const message of ['GTFS database unavailable','GTFS static data is being replaced','GTFS static data changed during request']){
   apiV2.getLineas.mockRejectedValueOnce(Error(message));await request(app).get('/v2/lineas').expect('Cache-Control','no-store').expect(503);
 }
 apiV2.getLineas.mockRejectedValueOnce(Error('unknown error'));await request(app).get('/v2/lineas').expect(500,{error:'unknown error'});
});
