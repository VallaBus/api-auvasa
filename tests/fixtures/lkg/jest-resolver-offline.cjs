// Test harness only. The copied macOS dev dependencies lack Linux's optional
// unrs native binding. Resolve with Node and the pure JavaScript fallback instead.
const Module=require('module'), fs=require('fs'), path=require('path');
function pathModuleResolve(basedir,request) {return path.resolve(basedir,request);}
class ResolverFactory {
 constructor(options={}) {this.options=options;}
 clearCache() {}
 cloneWithOptions(options) {return new ResolverFactory({...this.options,...options});}
 sync(basedir,request) {
  try {
   const paths=[basedir,...(this.options.modules||[]).filter(p=>p.startsWith('/'))];
   let path;
   try {path=Module.createRequire(basedir+'/__resolve__.js').resolve(request,{paths});}
   catch {
    const base=pathModuleResolve(basedir,request);
    const candidates=[base,...(this.options.extensions||['.js','.json','.node']).map(ext=>base+ext)];
    path=candidates.find(p=>{try{return fs.statSync(p).isFile();}catch{return false;}});
    if(!path) throw Error('Module not found: '+request);
   }
   return {path};
  } catch(error) {return {error:String(error)};}
 }
 async async(basedir,request) {return this.sync(basedir,request);}
}
const load=Module._load;
Module._load=function(request,...args) {
 if(request==='unrs-resolver') return {ResolverFactory};
 return load.call(this,request,...args);
};
