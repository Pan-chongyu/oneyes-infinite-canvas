import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { App, ConfigProvider } from 'antd';
import 'antd/dist/reset.css';
import '@/i18n';
import '@/styles/globals.css';
import { directorPlugin } from '@/components/canvas/director-plugin';
import { LegacyDirectorContent } from '@/components/canvas/director-legacy-node';
import { createDirectorRuntime } from '@/components/canvas/director-runtime';
import { directorObject, directorPreset, readDirectorScene } from '@/lib/canvas/director-scene';
import { directorInputs, directorInputSnapshot } from '@/lib/canvas/director-inputs';
import type { CanvasNodeContext } from '@/types/canvas-plugin';
import { createDirectorShot, recordDirectorFrame, shotScene } from '@/lib/canvas/director-sequence';
import { exportDirectorBundle } from '@/lib/canvas/director-export';
import { unzipSync } from 'fflate';
import { registerBuiltinNodes } from '@/components/canvas/nodes/builtin-nodes';
import { registerNodeDefinitions } from '@/lib/canvas/node-registry';
import { applyCanvasAgentOps } from '@/lib/canvas/canvas-agent-ops';
import { canonicalCanvas } from '@/lib/canvas/collaboration-document';
import { CanvasNode } from '@/components/canvas/canvas-node';
import { InfiniteCanvas } from '@/components/canvas/infinite-canvas';
import { useThemeStore } from '@/stores/use-theme-store';
import { getImageBlob, deleteStoredImages, uploadImage } from '@/services/image-storage';
import { localForageStorage } from '@/lib/localforage-storage';
import { canvasThemes } from '@/lib/canvas-theme';
import { getMediaBlob, uploadMediaFile } from '@/services/file-storage';
import { createCanvasNode, imageMetadata, videoMetadata } from '@/lib/canvas/canvas-node-factory';
import { getAntThemeConfig } from '@/lib/app-theme';
import { encodeChannelModel } from '@/stores/use-config-store';
import type { CanvasNodeData, CanvasConnection } from '@/types/canvas';
import type { CanvasPluginHost } from '@/types/canvas-plugin';
const upstream = new URLSearchParams(location.search).has('upstream');
const storage = upstream ? 'upstream-director-fixture' : 'director-fixture';
registerBuiltinNodes();
registerNodeDefinitions(upstream ? directorPlugin.nodes : [{ ...directorPlugin.nodes[0], Content: LegacyDirectorContent,
 onDoubleClick: ctx => { ctx.emit('director:open-legacy', ctx.node.id); return true; } }], 'director');
const modelNames=['gpt-5.2-2025-12-11','gpt-5.1-2025-11-13','gpt-5.2-a-very-long-official-model-version-2025-12-11'];
const modelOptions=[{value:'fixture-text',label:'隔离测试模型'},...['svip','vip'].flatMap(group=>modelNames.map(name=>({value:encodeChannelModel('fixture-'+group,name),label:`OneYes OpenAI 平台 / ${group.toUpperCase()} 高速稳定专线 / ${name}`})))];
const seed: CanvasNodeData = {id:'director',type:'director:stage',title:'3D 导演台',position:{x:0,y:0},width:400,height:370};
const saved = JSON.parse(await localForageStorage.getItem(storage) || 'null');
function Fixture() {
 const [nodes,setNodes] = useState<CanvasNodeData[]>(saved?.nodes || [seed]), [connections,setConnections] = useState<CanvasConnection[]>(saved?.connections || []);
 const [projectId,setProject] = useState('A'), [dark,setDark] = useState(new URLSearchParams(location.search).get('theme') === 'dark');
 const container=useRef<HTMLDivElement>(null),events=useRef({selection:0,drag:0,background:0,context:0,viewport:0});
 const [viewport,setViewport]=useState({x:20,y:20,k:1.86});
 const aiCalls=useRef<any[]>([]),reply=useRef('{}'),held=useRef(false),pending=useRef<((value:{text:string})=>void)|null>(null);
 document.documentElement.classList.toggle('dark',dark);
 document.documentElement.style.colorScheme=dark?'dark':'light';
 const applyOps:CanvasPluginHost['applyOps']=ops=>{const result=applyCanvasAgentOps({nodes,connections,projectId,title:'test',viewport:{x:0,y:0,k:1},selectedNodeIds:[]},ops);setNodes(result.nodes);setConnections(result.connections);};
 const host:CanvasPluginHost={projectId,getNode:id=>nodes.find(n=>n.id===id)||null,getNodes:()=>nodes,getConnections:()=>connections,getUpstream:id=>connections.filter(link=>link.toNodeId===id).map(link=>nodes.find(n=>n.id===link.fromNodeId)!).filter(Boolean),getDownstream:()=>[],updateMetadata:(id,patch)=>setNodes(old=>old.map(n=>n.id===id?{...n,metadata:{...n.metadata,...patch}}:n)),updateNode:()=>{},applyOps,ai:{generateText:async(prompt,options)=>{aiCalls.current.push({prompt,model:options?.model,system:options?.system,references:options?.references});if(held.current)return new Promise(resolve=>{pending.current=resolve;});return{text:reply.current};},listModels:()=>modelOptions,defaultModel:()=> 'fixture-text',isModelReady:()=>true,generateImage:async()=>{throw Error('Unexpected paid image call');},generateVideo:async()=>{throw Error('Unexpected paid video call');}},openPanel:()=>{},closePanel:()=>{}};
 const node=nodes.find(n=>n.id==='director'),theme=canvasThemes[dark?'dark':'light'];
 Object.assign(window,{directorTest:{
  state:()=>({nodes,connections,projectId}),
  remote:(scene:any)=>flushSync(()=>setNodes(old=>old.map(item=>item.id==='director'?{...item,metadata:{...item.metadata,directorScene:scene}}:item))),
  reply:(text:string,hold=false)=>{reply.current=text;held.current=hold;},
  resolveAi:()=>{pending.current?.({text:reply.current});pending.current=null;held.current=false;},
  ai:()=>aiCalls.current,
  assistantSettings:(settings:any)=>flushSync(()=>setNodes(old=>old.map(n=>n.id==='director'?{...n,metadata:{...n.metadata,directorAssistant:{...n.metadata?.directorAssistant,...settings}}}:n))),
  inputValidation:()=>{
   const node=(id:string,type:string,metadata:CanvasNodeData['metadata']={}):CanvasNodeData=>({id,type,title:id,metadata,position:{x:0,y:0},width:100,height:100});
   const group=node('group','group'),text=node('script','text',{content:'雨夜对白',groupId:'group'}),image=node('reference','image',{content:'data:image/png;base64,a',storageKey:'original',groupId:'group'}),config=node('config','config',{prompt:'远景与侧光'}),reference=node('role','studio:reference',{studio:{role:'戴帽子的主角',outfit:'蓝色外套',style:'电影感'}}),empty=node('empty','text',{content:'   '}),video=node('video','video',{content:'video.mp4'}),director=node('director','director:stage');
   const nodes=[director,group,text,image,config,reference,empty,video],ctx={node:director,getNodes:()=>nodes,getNode:(id:string)=>nodes.find(n=>n.id===id)||null,getUpstream:()=>[group,image,config,reference,empty,video],getConnections:()=>[]} as unknown as CanvasNodeContext;
   const inputs=directorInputs(ctx);director.metadata={directorAssistant:{sourceIds:['script']}};const snapshot=directorInputSnapshot(ctx);text.metadata!.content='晴天重逢';const changed=directorInputSnapshot(ctx).fingerprint!==snapshot.fingerprint;director.metadata.directorAssistant!.sourceIds=[];
   return {inputs:inputs.map(input=>[input.nodeId,input.kind]),role:inputs.at(-1)?.text,selected:snapshot.inputs.length,changed,empty:directorInputSnapshot(ctx).inputs.length};
  },
  inputs:async()=>{const canvas=new OffscreenCanvas(37,23);const paint=canvas.getContext('2d')!;paint.fillStyle='#765432';paint.fillRect(0,0,37,23);const image=await uploadImage(await canvas.convertToBlob({type:'image/png'}));const text=createCanvasNode('text',{x:1000,y:800},{content:'两人在雨夜街道面对面，暖色侧光。'}),reference=createCanvasNode('image',{x:1000,y:1000},imageMetadata(image));text.id='setup-text';text.title='连线剧本';reference.id='setup-image';reference.title='构图参考';flushSync(()=>{setNodes(old=>[...old,text,reference]);setConnections(old=>[...old,...[text,reference].map((n,index)=>({id:'setup-'+index,fromNodeId:n.id,toNodeId:'director'}))]);});},
  changeInput:()=>flushSync(()=>setNodes(old=>old.map(n=>n.id==='setup-text'?{...n,metadata:{...n.metadata,content:'已修改为室内对白'}}:n))),
  clearInputs:async()=>{await deleteStoredImages(nodes.filter(n=>n.id==='setup-image').map(n=>n.metadata!.storageKey!));flushSync(()=>{setNodes(old=>old.filter(n=>!n.id.startsWith('setup-')));setConnections(old=>old.filter(link=>!link.id.startsWith('setup-')));});},
  video:async()=>{const response=await fetch('oneyes-canvas://app/director-reference.mp4');const file=await uploadMediaFile(new Blob([await response.arrayBuffer()],{type:'video/mp4'}),'video');const node=createCanvasNode('video',{x:900,y:600},videoMetadata(file));node.id='reference-video';node.title='反推测试视频';flushSync(()=>setNodes(old=>[...old,node]));},
  removeVideo:()=>flushSync(()=>{const removed=new Set(nodes.filter(n=>n.id==='reference-video'||n.title==='视频反推 · 提示词').map(n=>n.id));setNodes(old=>old.filter(n=>!removed.has(n.id)));setConnections(old=>old.filter(link=>!removed.has(link.fromNodeId)&&!removed.has(link.toNodeId)));}),
  events:()=>events.current,
  resetEvents:()=>{events.current={selection:0,drag:0,background:0,context:0,viewport:0};},
  configure:(width=321,height=197)=>flushSync(()=>setNodes(old=>old.map(n=>n.id==='director'?{...n,metadata:{...n.metadata,directorScene:{...directorPreset('dialogue'),width,height}}}:n))),
  modelGallery:()=>{const scene=directorPreset();scene.camera={position:[9,10,16],target:[0,0.7,0],lens:40};scene.objects=(['person','chair','table','sofa','bed','door','window','tree','car'] as const).map((kind,index)=>({...directorObject(kind),position:[(index%3-1)*4,0,(Math.floor(index/3)-1)*4] as [number,number,number]}));flushSync(()=>setNodes(old=>old.map(node=>node.id==='director'?{...node,metadata:{...node.metadata,directorScene:scene}}:node)));},
  save:()=>localForageStorage.setItem(storage,JSON.stringify({nodes,connections})),
  attachment:async(key:string)=>{const file=await getMediaBlob(key);return file?{ bytes:file.size,type:file.type }:null;},
  sharedDirector:()=>canonicalCanvas({ title: 'test', nodes, connections }).nodes[0].metadata?.directorDesk,
  savedMotion:()=>{const scene=nodes[0].metadata!.directorScene!,shot=scene.shots![0];return [0,2.5,5].map(time=>shotScene(scene,shot,time).camera.lens);},
  image:async(index=0)=>{const image=nodes.filter(n=>n.type==='image')[index];const blob=await getImageBlob(image.metadata!.storageKey!);if(!blob)throw Error('Missing image');const bitmap=await createImageBitmap(blob);const canvas=new OffscreenCanvas(bitmap.width,bitmap.height),ctx=canvas.getContext('2d')!;ctx.drawImage(bitmap,0,0);const pixels=ctx.getImageData(0,0,bitmap.width,bitmap.height).data;const colors=new Set<string>();for(let i=0;i<pixels.length;i+=4)colors.add(pixels.slice(i,i+4).join(','));bitmap.close();return {width:canvas.width,height:canvas.height,bytes:blob.size,colors:colors.size,hash:Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))).join(',')};},
  switch:()=>flushSync(()=>{setProject('B');setNodes([{...seed}]);setConnections([]);}),
  remove:()=>flushSync(()=>setNodes(old=>old.filter(n=>n.id!=='director'))),
  theme:(value:boolean)=>flushSync(()=>{setDark(value);useThemeStore.getState().setTheme(value?'dark':'light');}),
  sequence:async()=>{
   const container=document.createElement('div');container.style.cssText='position:fixed;width:500px;height:300px';document.body.append(container);
   const scene=directorPreset();scene.width=317;scene.height=191;
   const shot=createDirectorShot(scene);shot.duration=0.5;shot.easing='linear';
   scene.objects[0].position[0]=1;scene.camera.roll=20;scene.camera.lens=35;
   const moving=recordDirectorFrame(shot,scene,0.5), other=createDirectorShot(scene);other.duration=0.5;other.width=193;other.height=311;scene.shots=[moving,other];
   const runtime=createDirectorRuntime(container,scene,{camera:()=>{},object:()=>{},select:()=>{},error:message=>{throw Error(message);}});
   try{
    runtime.interactive(false);let progress=0;
    const blob=await exportDirectorBundle(scene,{sequence:true,fps:4,signal:new AbortController().signal,render:async frame=>{runtime.update(frame,null);return runtime.capture();},progress:done=>{progress=done;}});
    const files=unzipSync(new Uint8Array(await blob.arrayBuffer())),pngs=Object.entries(files).filter(([name])=>name.endsWith('.png'));
    const sizes=[];for(const [,bytes] of pngs){const image=await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:'image/png'}));sizes.push([image.width,image.height]);image.close();}
    if(pngs[0][1].toString()===pngs[1][1].toString())throw Error('Actor/camera animation did not change the exported pixels');
    runtime.update(scene,null);const hash=async()=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await(await runtime.capture()).arrayBuffer()))).join(',');
    const rolled=await hash();runtime.mode('scene');runtime.mode('camera');if(await hash()!==rolled)throw Error('Camera roll changed after switching viewport modes');runtime.update(scene,null);if(await hash()!==rolled)throw Error('Repeated updates accumulated camera roll');
    return {sizes,progress,files:Object.keys(files)};
   }finally{runtime.dispose();container.remove();}
  },
  runtime:async()=>{
   const container=document.createElement('div');container.style.cssText='position:fixed;left:0;top:0;width:640px;height:400px';document.body.append(container);
   const scene=directorPreset();scene.width=317;scene.height=191;
   const cameras:any[]=[], patches:any[]=[];
   const runtime=createDirectorRuntime(container,scene,{camera:value=>cameras.push(value),object:(id,patch)=>patches.push({id,patch}),select:()=>{},error:()=>{}});
   try{
    const first=await runtime.capture();scene.objects[0].pose='sit';runtime.update(scene,scene.objects[0].id);runtime.mode('scene');runtime.transform('rotate');const second=await runtime.capture();
    const read=async(blob:Blob)=>{const image=await createImageBitmap(blob);const result=[image.width,image.height];image.close();return result;};
    const hash=async(blob:Blob)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))).join(',');
    const sizes=[await read(first),await read(second)];const differs=await hash(first)!==await hash(second);
    const passes=[];for(const output of ['depth','outline','mask','normal','transparent'] as const){const blob=await runtime.capture(output,scene.objects[0].id);passes.push({output,size:await read(blob),hash:await hash(blob)});}
    if(passes.some(pass=>pass.size[0]!==317||pass.size[1]!==191)||new Set(passes.map(pass=>pass.hash)).size!==5)throw Error('Director output passes must be distinct and retain exact pixel dimensions');
    const transparent=await createImageBitmap(await runtime.capture('transparent')),alphaCanvas=new OffscreenCanvas(transparent.width,transparent.height),alphaContext=alphaCanvas.getContext('2d')!;alphaContext.drawImage(transparent,0,0);const alpha=alphaContext.getImageData(0,0,transparent.width,transparent.height).data;transparent.close();
    if(!alpha.some((value,index)=>index%4===3&&value===0)||!alpha.some((value,index)=>index%4===3&&value===255))throw Error('Transparent output must contain transparent background and opaque subjects');
    if(await hash(await runtime.capture())!==await hash(second))throw Error('Output passes must restore all original materials and lighting');
    scene.objects[0].joints={leftArm:[0,0,100],leftElbow:[-50,0,0],head:[0,70,0]};runtime.update(scene,scene.objects[0].id);if(await hash(await runtime.capture())===await hash(second))throw Error('Joint articulation did not change the rendered pose');
    scene.objects[0].joints=undefined;runtime.update(scene,scene.objects[0].id);if(await hash(await runtime.capture())!==await hash(second))throw Error('Reset pose must restore original geometry');
    const light=scene.light;scene.light={...light,color:'#ffb878',ambient:0.3,fill:1,rim:2,shadows:false};runtime.update(scene,null);if(await hash(await runtime.capture())===await hash(second))throw Error('Lighting controls did not affect rendering');scene.light=light;runtime.update(scene,scene.objects[0].id);
    scene.guide='thirds';runtime.update(scene,scene.objects[0].id);runtime.mode('camera');const withGuide=await runtime.capture();const cleanExport=await hash(withGuide)===await hash(second);
    scene.objects[0].visible=false;runtime.update(scene,scene.objects[0].id);const hidden=await runtime.capture();const visibility=await hash(hidden)!==await hash(second);
    scene.objects[0].visible=true;scene.objects[0].position[1]=4;runtime.update(scene,scene.objects[0].id);runtime.ground(scene.objects[0].id);const grounded=patches.at(-1)?.patch.position[1];
    scene.objects[0].locked=true;runtime.update(scene,scene.objects[0].id);runtime.ground(scene.objects[0].id);const lock=patches.length===1;
    runtime.focus(scene.objects[0].id);runtime.view('top');const focused=cameras.length>=2&&cameras.every(camera=>camera.position.every(Number.isFinite)&&camera.target.every(Number.isFinite));
    scene.width=191;scene.height=317;runtime.update(scene,null);runtime.mode('camera');await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const rect=container.querySelector('[data-director-controls]')!.getBoundingClientRect();const portraitControls=Math.abs(rect.width/rect.height-191/317)<0.001;
    const max=Number(container.querySelector('canvas')!.getContext('webgl2')!.getParameter(WebGL2RenderingContext.MAX_TEXTURE_SIZE));scene.width=max+1;runtime.update(scene,null);let reason='';try{await runtime.capture();}catch(error){reason=(error as Error).message;}
    return {sizes,differs,reason,portraitControls,cleanExport,visibility,grounded,lock,focused};
   }finally{runtime.dispose();const canvases=container.querySelectorAll('canvas').length;container.remove();if(canvases)throw Error('Leaked renderer');}
  },
  validation:()=>{const scene=directorPreset();const copy=readDirectorScene(scene);copy.objects[0].position[0]=99;let invalid=0;for(const patch of [{schema:2},{width:0},{objects:[scene.objects[0],scene.objects[0]]},{camera:{...scene.camera,lens:NaN}}])try{readDirectorScene({...scene,...patch});}catch{invalid++;}return {independent:scene.objects[0].position[0]!==99,invalid};},
  clear:async()=>deleteStoredImages(nodes.filter(n=>n.type==='image').map(n=>n.metadata!.storageKey!)),
 }});
 return <ConfigProvider theme={getAntThemeConfig(dark)}><App><main style={{background:theme.canvas.background,color:theme.node.text,height:'100vh'}}><InfiniteCanvas containerRef={container} viewport={viewport} tool="select" onViewportChange={next=>{events.current.viewport++;setViewport(next);}} onCanvasMouseDown={()=>{events.current.background++;}}>
  {node&&<CanvasNode data={node} scale={viewport.k} isSelected isRelated={false} isFocusRelated={false} isConnectionTarget={false} isConnecting={false} showPanel={false} showImageInfo={false} pluginHost={host}
   onSelectCapture={()=>{events.current.selection++;}} onMouseDown={event=>{event.stopPropagation();events.current.drag++;}} onContextMenu={event=>{event.preventDefault();events.current.context++;}}
   onHoverStart={()=>{}} onHoverEnd={()=>{}} onConnectStart={()=>{}} onResizeStart={()=>{}} onResize={()=>{}} onResizeEnd={()=>{}} onContentChange={()=>{}} onTitleChange={()=>{}}/>}
 </InfiniteCanvas></main></App></ConfigProvider>;
}
useThemeStore.getState().setTheme(new URLSearchParams(location.search).get('theme') === 'dark' ? 'dark' : 'light');
createRoot(document.getElementById('root')!).render(<Fixture/>);
