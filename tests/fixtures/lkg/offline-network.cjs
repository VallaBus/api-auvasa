const fetchOriginal=global.fetch;
global.fetch=(input,options)=>{
 const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
 if (!['127.0.0.1','localhost','[::1]'].includes(url.hostname)) throw Error('Offline test blocked external fetch');
 return fetchOriginal(input,options);
};
