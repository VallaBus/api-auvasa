// Follow private generation notifications; never acknowledge failed imports.
function createRealtimeFollower({url,update,fetchImpl=fetch,onError=()=>{},wait=ms=>new Promise(r=>setTimeout(r,ms))}) {
  let stopped=false,controller,version='',running,failures=0;
  async function loop() {
    while(!stopped) {
      controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort(),25000);
      try {
        const target=new URL(url);target.searchParams.set('after',version);
        const response=await fetchImpl(target,{signal:controller.signal,cache:'no-store'});
        if(!response.ok)throw Error(`Realtime notification HTTP ${response.status}`);
        const next=await response.json();
        if(typeof next.version!=='string'||!next.version)throw Error('Invalid realtime generation');
        clearTimeout(timeout);
        if(stopped)break;
        if(next.version!==version) {await update();version=next.version;}
        failures=0;
      } catch(error) {
        if(stopped)break;
        onError(error);failures+=1;
        await wait(Math.min(30000,1000*2**Math.min(failures-1,5)));
      } finally {clearTimeout(timeout);}
    }
  }
  return {start(){if(!running)running=loop();return running;},stop(){stopped=true;controller?.abort();},get version(){return version;}};
}
module.exports={createRealtimeFollower};
