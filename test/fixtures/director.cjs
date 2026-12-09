const { app, BrowserWindow, protocol, net, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { writeFile, readFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const {createMediaTools}=require('../../desktop/media-tools.cjs');
const { tmpdir } = require('node:os');
const { route } = require('../../desktop/protocol.cjs');
const { unzipSync } = require('node:module').createRequire(require.resolve('../../web/package.json'))('fflate');
const { verifyUpstreamDirector } = require('./director-upstream.cjs');
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
if(process.env.CANVAS_DIRECTOR_TEST_PROFILE)app.setPath('userData',process.env.CANVAS_DIRECTOR_TEST_PROFILE);
app.whenReady().then(async()=>{
 const media=createMediaTools({directory:process.env.CANVAS_DIRECTOR_TEST_PROFILE,binaries:resolve('desktop/media-bin'),changed:state=>{if(!win.isDestroyed())win.webContents.send('media:state',state);}});
 protocol.handle('oneyes-canvas',request=>{if(new URL(request.url).pathname.startsWith('/media-tools/'))return media.request(request);const {file}=route(request.url,process.env.CANVAS_DIRECTOR_TEST_ROOT);assert.ok(file);return net.fetch(file);});
 ipcMain.handle('media:create',(_event,operation,count,options)=>media.create(operation,count,options));ipcMain.handle('media:start',async(_event,id)=>{try{return{data:await media.start(id)}}catch(error){return{error:error.message}}});ipcMain.handle('media:release',(_event,id)=>media.release(id));
 ipcMain.handle('diagnostics:report',()=>null);
 const win=new BrowserWindow({show:false,width:1280,height:900,webPreferences:{preload:resolve('desktop/preload.cjs'),contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}}),js=code=>win.webContents.executeJavaScript(code).catch(error=>{throw new Error(error.message+' Fixture: '+code);});
 win.webContents.on('console-message',event=>{if(event.level==='error')console.error('Director renderer:',event.message);});
 await promisify(execFile)(join(resolve('desktop/media-bin'),process.platform==='win32'?'ffmpeg.exe':'ffmpeg'),['-v','error','-nostdin','-y','-f','lavfi','-i','testsrc2=s=96x64:r=12:d=1','-c:v','libx264','-pix_fmt','yuv420p',join(process.env.CANVAS_DIRECTOR_TEST_ROOT,'director-reference.mp4')]);
 const screenshot=async(name)=>{if(!process.env.CANVAS_DIRECTOR_SCREENSHOT)return;win.showInactive();await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await new Promise(resolve=>setTimeout(resolve,500));await writeFile(join(tmpdir(),name),(await win.capturePage()).toPNG());win.hide();};
 const external=[];win.webContents.session.webRequest.onBeforeRequest((details,callback)=>{const blocked=/^https?:/.test(details.url);if(blocked)external.push(details.url);callback({cancel:blocked});});
 let exportedFile,downloads=0;
 win.webContents.session.on('will-download',(_event,item)=>{item.setSavePath(join(process.env.CANVAS_DIRECTOR_TEST_PROFILE,item.getFilename()));item.once('done',(_event,state)=>{exportedFile=state==='completed'?item.getSavePath():state;downloads++;});});
 const wait=async(code)=>{const until=Date.now()+20000;while(!(typeof code==='function'?await code():await js(code))){if(Date.now()>until)throw Error('Timed out: '+code);await new Promise(resolve=>setTimeout(resolve,25));}};
 const phase=async(name,task)=>{console.log('DIRECTOR_PHASE',name);await task();console.log('DIRECTOR_PHASE_OK',name);};
 const step=async(label)=>{const selector=`button[aria-label="导演台步骤：${label}"]`;await js(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'nearest'})`);await pointerClick(selector);await wait(`document.querySelector('button[aria-label="导演台步骤：${label}"]')?.getAttribute('aria-current')==='step'`);};
 const click=async(text)=>{
  if(text==='输出取景图')await step('导出');
  const locate=`Array.from(document.querySelectorAll('button')).find(item=>item.textContent.trim()===${JSON.stringify(text)}||item.getAttribute('aria-label')===${JSON.stringify(text)})`;
  const location=await js(`(()=>{const button=${locate};if(!button)throw Error('Missing button: '+${JSON.stringify(text)});if(button.checkVisibility())return null;return button.closest('section[aria-label="导演台交付"]')?'导出':button.closest('section[aria-label="分镜时间轴"]')?'排镜头':button.closest('aside[aria-label="导演台设置"]')?'布景':null;})()`);
  if(location)await step(location);
  await js(`(()=>{const button=${locate};for(let parent=button.parentElement;parent;parent=parent.parentElement)if(parent.tagName==='DETAILS'&&!parent.open)parent.querySelector('summary').click();if(!button.checkVisibility()||button.disabled)throw Error('Button unavailable: '+${JSON.stringify(text)});button.scrollIntoView({block:'nearest'});button.click();})()`);
 };

 const settings=async(value)=>{if(!await js('document.querySelector("aside[aria-label=导演台设置]").checkVisibility()'))await step('布景');const label={object:'物体',camera:'镜头',light:'环境'}[value];await js(`Array.from(document.querySelectorAll('aside[aria-label="导演台设置"] .ant-segmented-item')).find(item=>item.textContent.trim()===${JSON.stringify(label)}).click()`);await wait(`document.querySelector('aside[aria-label="导演台设置"] .ant-segmented-item-selected')?.textContent.trim()===${JSON.stringify(label)}`);};
 const pointerClick=async(selector,edge=false,button='left')=>{
  // Unrelated spinners may run forever. Wait for this target's layout and hit test instead.
  let point;
  await wait(async()=>{const next=await js(`(()=>{const target=document.querySelector(${JSON.stringify(selector)});if(!target?.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})||target.disabled)return null;const rect=target.getBoundingClientRect(),point={x:Math.round(rect.x+${edge==='end'?'rect.width-12':edge?'4':'rect.width/2'}),y:Math.round(rect.y+${edge==='end'?'rect.height-12':edge?'4':'rect.height/2'})};return target.contains(document.elementFromPoint(point.x,point.y))?point:null;})()`);const stable=next&&point&&next.x===point.x&&next.y===point.y;point=next;return stable;});
  win.webContents.sendInputEvent({type:'mouseMove',...point});win.webContents.sendInputEvent({type:'mouseDown',button,clickCount:1,...point});win.webContents.sendInputEvent({type:'mouseUp',button,clickCount:1,...point});
 };
 const verifyDismissal=async()=>{
  await settings('camera');
  const clean={selection:0,drag:0,background:0,context:0,viewport:0};
  assert.equal(await js('Boolean(document.querySelector("[data-canvas-shortcuts-ignore] .ant-modal"))'),true);
  for(const method of ['pointer','escape','space','mask']){
   await js('directorTest.resetEvents()');
   if(method==='pointer')await pointerClick('button[aria-label=Close]');
   else if(method==='mask')await pointerClick('.ant-modal-wrap',true);
   else{
    await js(`document.querySelector(${JSON.stringify(method==='space'?'button[aria-label=Close]':'.ant-modal')}).focus()`);
    const keyCode=method==='space'?'Space':'Escape';win.webContents.sendInputEvent({type:'keyDown',keyCode});win.webContents.sendInputEvent({type:'keyUp',keyCode});
   }
   await wait('!document.querySelector("[data-director-editor]")');
   await wait('!document.querySelector(".ant-modal-wrap")');
   assert.deepEqual(await js('directorTest.events()'),clean,`${method} dismissal must not select, drag, zoom or capture behind the dialog`);
   if(method==='mask'){
    await pointerClick('[data-canvas-surface]','end');await wait('directorTest.events().background===1');
   }
   await click('打开导演台');await wait('document.querySelector("[data-director-editor]")');
   await settings('camera');
   assert.equal(await js('document.querySelector("input[aria-label=镜头焦距]").value'),'85','closing retains scene edits');
  }
  await js('directorTest.resetEvents()');await pointerClick('.ant-modal-title',false,'right');
  assert.deepEqual(await js('directorTest.events()'),clean,'dialog context menu must not reach the node or canvas');
 };
 const shortcut=async(keyCode,modifiers=[])=>{await js('window.directorKeyUp=false;window.addEventListener("keyup",()=>requestAnimationFrame(()=>{window.directorKeyUp=true}),{once:true,capture:true});document.querySelector("[data-director-viewport]").focus()');win.webContents.sendInputEvent({type:'keyDown',keyCode,modifiers});win.webContents.sendInputEvent({type:'keyUp',keyCode,modifiers});await wait('window.directorKeyUp');};
 const verifyOperations=async()=>{
  await step('布景');
  const original=await js('directorTest.state().nodes[0].metadata.directorScene');
  const scene={...structuredClone(original),camera:{position:[0,0,5],target:[0,0,0],lens:50,roll:0},objects:[{...structuredClone(original.objects[0]),kind:'box',name:'操作测试方块',position:[0,0,0],rotation:[0,0,90],scale:[1,1,1],locked:false,visible:true}],shots:[]};
  await js(`directorTest.remote(${JSON.stringify(scene)})`);await shortcut('Q');
  await wait('document.querySelector("button[aria-label=选择]").getAttribute("aria-pressed")==="true"');
  const controls='[data-director-controls]';
  await js('document.querySelector("[data-director-viewport]").scrollIntoView({block:"center"})');
  const rect=()=>js(`(()=>{const rect=document.querySelector(${JSON.stringify(controls)}).getBoundingClientRect();return{x:rect.x,y:rect.y,width:rect.width,height:rect.height}})()`);
  const press=async(point,count=1)=>{win.webContents.sendInputEvent({type:'mouseMove',...point});win.webContents.sendInputEvent({type:'mouseDown',...point,button:'left',clickCount:count});win.webContents.sendInputEvent({type:'mouseUp',...point,button:'left',clickCount:count});await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');};
  let bounds=await rect();await press({x:Math.round(bounds.x+8),y:Math.round(bounds.y+8)});
  await wait('document.querySelector("[data-director-selection]").textContent.includes("未选中物体")');
  await shortcut('Delete');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),scene,'blank click clears selection and deletion must not remove a different object');
  bounds=await rect();await press({x:Math.round(bounds.x+bounds.width/2),y:Math.round(bounds.y+bounds.height/2)});
  await wait('document.querySelector("input[aria-label=物体名称]")?.value==="操作测试方块"');
  await shortcut('W');await click('变换吸附');await wait('document.querySelector("button[aria-label=变换吸附]").getAttribute("aria-pressed")==="true"');
  const drag=async(vertical=false)=>{
   await js('document.querySelector("[data-director-viewport]").scrollIntoView({block:"center"})');const box=await rect();
   const camera=await js('directorTest.state().nodes[0].metadata.directorScene.camera'),object=await js('directorTest.state().nodes[0].metadata.directorScene.objects[0]');
   // Front camera: project the selected object's origin, then grab its X handle.
   const unit=box.height/(2*(35/(scene.width/scene.height))/(2*camera.lens)*camera.position[2]);
   const origin={x:box.x+box.width/2+object.position[0]*unit,y:box.y+box.height/2-object.position[1]*unit};
   const start={x:Math.round(origin.x+(vertical?0:box.height*0.09)),y:Math.round(origin.y-(vertical?box.height*0.09:0))},end={x:start.x+(vertical?0:23),y:start.y-(vertical?23:0)};
   win.webContents.sendInputEvent({type:'mouseMove',...start});await js('new Promise(resolve=>requestAnimationFrame(resolve))');
   win.webContents.sendInputEvent({type:'mouseDown',...start,button:'left',clickCount:1});win.webContents.sendInputEvent({type:'mouseMove',...end,button:'left'});win.webContents.sendInputEvent({type:'mouseUp',...end,button:'left',clickCount:1});
   await wait(`JSON.stringify(directorTest.state().nodes[0].metadata.directorScene.objects[0].position)!==${JSON.stringify(JSON.stringify(object.position))}`);
   return js('directorTest.state().nodes[0].metadata.directorScene.objects[0].position');
  };
  await screenshot('oneyes-director-before-drag.png');const world=await drag();assert.ok(world[0]>0);assert.equal(world[1],0);assert.ok(Math.abs(world[0]*10-Math.round(world[0]*10))<1e-8,'real gizmo movement snaps to tenths');
  await click('撤销');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),scene,'one gizmo gesture is one undo step');await click('重做');
  await pointerClick('[aria-label="变换坐标系"]');await wait('Array.from(document.querySelectorAll(".ant-select-item-option")).some(item=>item.textContent==="物体坐标")');await js('Array.from(document.querySelectorAll(".ant-select-item-option")).find(item=>item.textContent==="物体坐标").click()');
  const local=await drag(true);assert.ok(Math.abs(local[0]-world[0])<1e-8);assert.ok(local[1]>0,'local X follows a rotated object instead of the world X axis');
  await shortcut('E');assert.equal(await js('document.querySelector("button[aria-label=旋转]").getAttribute("aria-pressed")'),'true');
  await shortcut('R');assert.equal(await js('document.querySelector("button[aria-label=缩放]").getAttribute("aria-pressed")'),'true');
  assert.ok(await js('document.querySelector("[aria-label=变换坐标系]").closest(".ant-select").classList.contains("ant-select-disabled")'),'scale uses object axes explicitly');
  await shortcut('Q');assert.ok(await js('document.querySelector("button[aria-label=变换吸附]").disabled'),'selection mode cannot start a transform');
  await click('取消选择物体');await wait('document.querySelector("[data-director-selection]").textContent.includes("未选中物体")');
  await shortcut('F',['shift']);const fitted=await js('directorTest.state().nodes[0].metadata.directorScene.camera');assert.ok(fitted.position.every(Number.isFinite));
  await click('撤销');await shortcut('Q');
  // Focus is camera-only; it never moves the subject or changes output dimensions.
  const before=await js('directorTest.state().nodes[0].metadata.directorScene');assert.deepEqual(before.objects[0].position,local);assert.equal(before.width,scene.width);assert.equal(before.height,scene.height);
  await click('显示全部物体');await wait('directorTest.state().nodes[0].metadata.directorScene.camera.position[2]!==5');await click('撤销');
  await js(`directorTest.remote(${JSON.stringify(scene)})`);bounds=await rect();
  await press({x:Math.round(bounds.x+bounds.width/2),y:Math.round(bounds.y+bounds.height/2)},2);
  await wait('directorTest.state().nodes[0].metadata.directorScene.camera.position[2]!==5');
  assert.equal(await js('document.querySelector("input[aria-label=物体名称]").value'),'操作测试方块','double-click selects and focuses the actual subject');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene.objects'),scene.objects,'focus cannot alter geometry');
  await click('导演台操作指南');await wait('document.querySelector(".ant-popover:not(.ant-popover-hidden)")?.textContent.includes("Shift F")');await click('导演台操作指南');
  await shortcut('W');await click('变换吸附');await shortcut('Q');
  await js(`directorTest.remote(${JSON.stringify(original)})`);await settings('object');await js('document.querySelector("aside[aria-label=导演台设置] button[aria-pressed]").click()');
  await screenshot('oneyes-director-operations-light.png');
 };
 const verifyEditing=async()=>{
  await settings('object');
  const count=await js('directorTest.state().nodes[0].metadata.directorScene.objects.length');
  const command=process.platform==='darwin'?'meta':'control';
  await js('document.querySelector("button[aria-label=复制物体]").click()');await wait(`directorTest.state().nodes[0].metadata.directorScene.objects.length===${count+1}`);
  await shortcut('Z',[command]);await wait(`directorTest.state().nodes[0].metadata.directorScene.objects.length===${count}`);
  await shortcut('Z',[command,'shift']);await wait(`directorTest.state().nodes[0].metadata.directorScene.objects.length===${count+1}`);
  await shortcut('Backspace',[command]);assert.equal(await js('directorTest.state().nodes[0].metadata.directorScene.objects.length'),count+1,'text-editing modifier must not remove objects');
  await shortcut('Delete');await wait(`directorTest.state().nodes[0].metadata.directorScene.objects.length===${count}`);
  await click('撤销');await wait(`directorTest.state().nodes[0].metadata.directorScene.objects.length===${count+1}`);
  await click('撤销');await wait(`directorTest.state().nodes[0].metadata.directorScene.objects.length===${count}`);
  await js('document.querySelector("aside[aria-label=导演台设置] button[aria-pressed]").click()');
  await js('document.querySelector("button[aria-label^=锁定]").click()');await wait('document.querySelector("input[aria-label=物体名称]").disabled');
  await shortcut('Delete');assert.equal(await js('directorTest.state().nodes[0].metadata.directorScene.objects.length'),count,'locked object must resist keyboard deletion');
  await js('document.querySelector("button[aria-label^=解锁]").click()');await wait('!document.querySelector("input[aria-label=物体名称]").disabled');
  await js('document.querySelector("button[aria-label^=隐藏]").click()');await wait('directorTest.state().nodes[0].metadata.directorScene.objects[0].visible===false');
  await click('撤销');await wait('directorTest.state().nodes[0].metadata.directorScene.objects[0].visible!==false');
  await settings('camera');const shotCount=await js('directorTest.state().nodes[0].metadata.directorScene.shots?.length||0');await click('保存当前机位');await wait(`directorTest.state().nodes[0].metadata.directorScene.shots.length===${shotCount+1}`);
  const saved=await js('directorTest.state().nodes[0].metadata.directorScene.shots.at(-1)');
  await click('85 mm');await wait('directorTest.state().nodes[0].metadata.directorScene.camera.lens===85');
  await click('恢复此机位');await wait(`directorTest.state().nodes[0].metadata.directorScene.camera.lens===${saved.camera.lens}`);
  const restored=await js('directorTest.state().nodes[0].metadata.directorScene');assert.deepEqual(restored.camera,saved.camera);assert.equal(restored.width,saved.width);assert.equal(restored.height,saved.height);
 };
 const verifySceneExchange=async()=>{
  const original=await js('directorTest.state().nodes[0].metadata.directorScene');
  const imported=structuredClone(original);imported.note='雨夜对话';imported.objects[0].joints={head:[0,45,0],leftArm:[0,0,80]};imported.objects[0].roughness=0.4;imported.light={...imported.light,fill:1,rim:2,ambient:0.5};
  const file=JSON.stringify({format:'oneyes-director',version:1,scene:imported});
  const upload=async(text)=>js(`(()=>{const input=document.querySelector('input[aria-label="导入导演台场景文件"]'),transfer=new DataTransfer();transfer.items.add(new File([${JSON.stringify(text)}],'场景.json',{type:'application/json'}));input.files=transfer.files;input.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await upload(file);await wait('directorTest.state().nodes[0].metadata.directorScene.note==="雨夜对话"');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),imported);
  await click('导出场景');
  const until=Date.now()+20000;while(!exportedFile){if(Date.now()>until)throw Error('Scene export did not download');await new Promise(resolve=>setTimeout(resolve,25));}
  assert.deepEqual(JSON.parse(await readFile(exportedFile,'utf8')),{format:'oneyes-director',version:1,scene:imported});
  await upload('{');await wait('document.body.textContent.includes("不是有效的 JSON")');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),imported,'invalid file cannot overwrite scene');
  await click('撤销');await wait('directorTest.state().nodes[0].metadata.directorScene.note!=="雨夜对话"');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),original,'scene import must be one undo step');
  await settings('object');await js('Array.from(document.querySelectorAll("summary")).find(item=>item.textContent==="精细调姿").click()');
  await wait(`document.querySelector('input[aria-label="关节旋转（度） Y"]')`);
  await js(`(()=>{const input=document.querySelector('input[aria-label="关节旋转（度） Y"]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'35');input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await wait('directorTest.state().nodes[0].metadata.directorScene.objects[0].joints?.head?.[1]===35');
  await click('重置此关节');await wait('!directorTest.state().nodes[0].metadata.directorScene.objects[0].joints?.head');
  await click('撤销');await wait('directorTest.state().nodes[0].metadata.directorScene.objects[0].joints?.head?.[1]===35');await click('撤销');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),original);
  await settings('camera');await click('保存当前机位');await click('复制机位');await wait(`directorTest.state().nodes[0].metadata.directorScene.shots.length===${original.shots.length+2}`);
  const copy=await js('directorTest.state().nodes[0].metadata.directorScene.shots.at(-1)');assert.notEqual(copy.id,original.shots.at(-1).id);
  await click('机位前移');await wait(`directorTest.state().nodes[0].metadata.directorScene.shots[${original.shots.length}].id===${JSON.stringify(copy.id)}`);await click('撤销');await click('撤销');await click('撤销');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),original);
 };
 const verifyTimeline=async()=>{
  await click('选择分镜 1');
  const original=await js('directorTest.state().nodes[0].metadata.directorScene');
  const input=async(label,value)=>js(`(()=>{const field=document.querySelector('input[aria-label=${JSON.stringify(label)}]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(String(value))});field.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await input('分镜时长',0.5);await wait('directorTest.state().nodes[0].metadata.directorScene.shots[0].duration===0.5');
  await click('85 mm');await wait('directorTest.state().nodes[0].metadata.directorScene.camera.lens===85');
  await click('记录当前场景为末帧');await wait('directorTest.state().nodes[0].metadata.directorScene.shots[0].keyframes?.length===1');
  const before=await js('directorTest.state().nodes[0].metadata.directorScene');assert.equal(before.shots[0].camera.lens,original.shots[0].camera.lens);assert.equal(before.shots[0].keyframes[0].frame.camera.lens,85);
  await input('分镜时长',0.25);await wait('document.body.textContent.includes("时长不能短于已有关键帧")');assert.equal(await js('directorTest.state().nodes[0].metadata.directorScene.shots[0].duration'),0.5);
  await js('Array.from(document.querySelectorAll("label.ant-checkbox-wrapper")).find(label=>label.textContent.includes("同步缩放动作时间")).querySelector("input").click()');
  await input('分镜时长',1);await wait('directorTest.state().nodes[0].metadata.directorScene.shots[0].keyframes[0].time===1');assert.equal(await js('document.querySelector("[data-director-frame-state]").textContent.includes("1s")'),true);
  await input('分镜时长',0.5);await wait('directorTest.state().nodes[0].metadata.directorScene.shots[0].keyframes[0].time===0.5');
  await step('预演');await click('预演此镜');await wait('document.querySelector("[data-director-time]")?.textContent.startsWith("0.50") && document.body.textContent.includes("预演已暂停")');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),before,'preview must never overwrite persisted scene');
  assert.equal(await js('document.querySelector("input[aria-label=镜头焦距]").disabled'),true);
  await click('下一步：导出');await wait(`document.querySelector('nav button[aria-current=step]').getAttribute('aria-label')==='导演台步骤：导出'`);await step('预演');await click('预览关键帧 0.5');
  await click('编辑此帧');await wait('!document.querySelector("input[aria-label=镜头焦距]").disabled');await click('35 mm');await wait('directorTest.state().nodes[0].metadata.directorScene.camera.lens===35');
  await click('保存当前帧');await wait('directorTest.state().nodes[0].metadata.directorScene.shots[0].keyframes[0].frame.camera.lens===35');
  const keys=await js('directorTest.state().nodes[0].metadata.directorScene.shots[0].keyframes');assert.equal(keys.length,1);assert.equal(keys[0].id,before.shots[0].keyframes[0].id,'editing a frame replaces its key, preserving identity');
  await step('导出');await js('Array.from(document.querySelectorAll("summary")).find(item=>item.textContent==="整套分镜与序列导出").click()');await input('序列帧率',4);await wait('document.querySelector("input[aria-label=序列帧率]").value==="4"');
  const previous=downloads;await click('导出 PNG 序列');await wait('document.querySelector("input[aria-label=序列帧率]").disabled');
  const until=Date.now()+20000;while(downloads===previous){if(Date.now()>until)throw Error('PNG sequence did not download');await new Promise(resolve=>setTimeout(resolve,25));}
  const archive=unzipSync(new Uint8Array(await readFile(exportedFile))),images=Object.entries(archive).filter(([name])=>name.endsWith('.png'));
  assert.equal(images.length,2);assert.notDeepEqual(images[0][1],images[1][1]);for(const [,bytes] of images){const png=Buffer.from(bytes);assert.equal(png.readUInt32BE(16),321);assert.equal(png.readUInt32BE(20),197);}
  assert.ok(archive['storyboard.html']&&archive['shotlist.csv']&&archive['scene.json']);
  await wait('!document.querySelector("input[aria-label=序列帧率]").disabled');await input('序列帧率',24);const complete=downloads;
  await click('导出 PNG 序列');await wait('Array.from(document.querySelectorAll("button")).some(item=>item.textContent==="取消导出")');await click('取消导出');await wait('document.body.textContent.includes("导出已取消")');assert.equal(downloads,complete,'cancelled render must not download a partial archive');
  await js('Array.from(document.querySelectorAll("summary")).find(item=>item.textContent==="整套分镜与序列导出").click()');
  await step('排镜头');
  while(await js('JSON.stringify(directorTest.state().nodes[0].metadata.directorScene)')!==JSON.stringify(original)){
   assert.equal(await js('document.querySelector("button[aria-label=撤销]").disabled'),false,'all timeline edits must be undoable');
   const state=await js('JSON.stringify(directorTest.state().nodes[0].metadata.directorScene)');await click('撤销');await wait(`JSON.stringify(directorTest.state().nodes[0].metadata.directorScene)!==${JSON.stringify(state)}`);
  }
 };
 const verifyRemote=async()=>{
  await settings('camera');const original=await js('directorTest.state().nodes[0].metadata.directorScene');
  const remote=structuredClone(original);remote.camera.lens=70;
  await js(`directorTest.remote(${JSON.stringify(remote)})`);await wait('document.querySelector("input[aria-label=镜头焦距]").value==="70" && document.querySelector("button[aria-label=撤销]").disabled');
  await click('35 mm');await click('撤销');await wait('directorTest.state().nodes[0].metadata.directorScene.camera.lens===70');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),remote,'undo after a shared update must not restore an earlier complete scene');
  await js(`directorTest.remote(${JSON.stringify(original)})`);await wait('document.querySelector("button[aria-label=撤销]").disabled');
 };
 const verifyModelLabels=async()=>{
  const picker='[data-director-node] .ant-select',popup='.ant-select-dropdown:not(.ant-select-dropdown-hidden)',version='gpt-5.2-2025-12-11';
  await pointerClick(picker);await wait(`document.querySelector('${popup} [data-director-model-name]')`);
  const rows=await js(`Array.from(document.querySelectorAll('${popup} .ant-select-item-option')).map(item=>({name:item.querySelector('[data-director-model-name]')?.textContent,channel:item.querySelector('[data-director-model-channel]')?.textContent}))`);
  assert.equal(rows.filter(row=>row.name===version).length,2);assert.ok(rows.some(row=>row.channel?.includes('SVIP 高速稳定专线')));assert.ok(rows.some(row=>row.channel?.includes('VIP 高速稳定专线')));
  const metrics=await js(`Array.from(document.querySelectorAll('${popup} [data-director-model-name]')).map(item=>({width:item.clientWidth,scroll:item.scrollWidth,whiteSpace:getComputedStyle(item).whiteSpace}))`);assert.ok(metrics.every(item=>item.scroll<=item.width+1&&item.whiteSpace==='normal'),'long versions wrap rather than truncate');
  await screenshot('oneyes-director-models-light.png');
  await js(`document.querySelector('[aria-label="导演台创作模型"]').focus()`);await win.webContents.insertText('gpt-5.1');
  await wait(`document.querySelectorAll('${popup} .ant-select-item-option').length===2`);assert.ok(await js(`Array.from(document.querySelectorAll('${popup} [data-director-model-name]')).every(item=>item.textContent==='gpt-5.1-2025-11-13')`),'search can distinguish model versions');
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});await wait(`!document.querySelector('${popup}')`);
  await pointerClick(picker);await wait(`document.querySelector('${popup} [data-director-model-name]')`);
  await js(`Array.from(document.querySelectorAll('${popup} .ant-select-item-option')).find(item=>item.querySelector('[data-director-model-name]')?.textContent==='${version}'&&item.textContent.includes('SVIP 高速稳定专线')).click()`);
  await wait(`document.querySelector('${picker} [data-director-model-name]')?.textContent==='${version}'`);
  const value=await js('directorTest.state().nodes[0].metadata.directorAssistant.model');assert.match(value,/fixture-svip/);assert.ok(value.endsWith(version),'selection retains the actual channel and complete version');
  assert.ok(await js(`(()=>{const item=document.querySelector('${picker} [data-director-model-name]');return item.scrollWidth<=item.clientWidth+1})()`),'selected version remains readable');
  await js('directorTest.theme(true)');await pointerClick(picker);await wait(`document.querySelector('${popup} [data-director-model-name]')`);await screenshot('oneyes-director-models-dark.png');
  assert.equal(await js(`getComputedStyle(document.querySelector('${picker} [data-director-model-name]')).color===getComputedStyle(document.querySelector('[data-director-node]')).color`),true,'opening search does not fade the selected version into placeholder text');
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});await wait(`!document.querySelector('${popup}')`);await js('directorTest.theme(false)');
  await click('打开导演台');await wait('document.querySelector("[data-director-editor]")');await js('document.querySelector("[data-director-assistant] summary").click()');
  assert.equal(await js('document.querySelector("[data-director-assistant] [data-director-model-name]").textContent'),version,'editor uses the same model-first label');
  await click('Close');await wait('!document.querySelector("[data-director-editor]")');await js('directorTest.assistantSettings({model:"fixture-text"})');
  assert.equal(await js('directorTest.ai().length'),0,'browsing and changing models never generates content');
 };
 const verifyQuickSetup=async()=>{
  const validation=await js('directorTest.inputValidation()');assert.deepEqual(validation.inputs,[['script','text'],['reference','image'],['config','text'],['role','text']]);assert.match(validation.role,/蓝色外套/);assert.equal(validation.selected,1);assert.equal(validation.changed,true);assert.equal(validation.empty,0,'explicit empty selection never falls back to all inputs');
  const input=async(value)=>js(`(()=>{const field=document.querySelector('textarea[aria-label="导演台创作提示词"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(value)});field.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await js('directorTest.inputs()');await wait(`document.querySelector('button[aria-label="参考：构图参考"]')`);
  await input('按参考布景，焦距改为 70mm');
  await screenshot('oneyes-director-setup-light.png');await js('directorTest.theme(true)');await screenshot('oneyes-director-setup-dark.png');await js('directorTest.theme(false)');
  const count=await js('directorTest.ai().length');assert.equal(count,0,'mounting, connecting and configuring never submits AI calls');
  await js('directorTest.remote(undefined);directorTest.assistantSettings({mode:"video"});directorTest.reply(JSON.stringify({summary:"参考布景",scene:{camera:{lens:70},objects:[{id:"ai-table",kind:"table",name:"AI 布景桌",position:[0,0,1],scale:[1,1,1]}]}}),true);directorTest.resetEvents()');
  await js('document.querySelector("[data-director-node] button.ant-btn-primary").scrollIntoView({block:"nearest"})');
  await pointerClick('[data-director-node] button.ant-btn-primary');
  await wait(`directorTest.ai().length===${count+1} && document.body.textContent.includes("取消生成")`);
  await js('document.querySelector("[data-director-node] button.ant-btn-primary").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');
  assert.equal(await js('document.querySelector("[data-director-editor]")'),null,'generating and double-clicking the button never opens the editor');
  assert.equal(await js('directorTest.state().nodes[0].metadata.directorScene'),undefined,'a fresh node has no saved stage before the model result');const call=await js('directorTest.ai().at(-1)'),requested=JSON.parse(call.prompt);
  assert.match(call.prompt,/按参考布景/);assert.match(call.prompt,/两人在雨夜街道面对面/);assert.equal(call.references.length,1);assert.match(call.references[0],/^data:image\//);
  const dimensions=await js('createImageBitmap(new Blob([Uint8Array.from(atob(directorTest.ai().at(-1).references[0].split(",")[1]),c=>c.charCodeAt(0))])).then(image=>{const size=[image.width,image.height];image.close();return size;})');assert.deepEqual(dimensions,[37,23],'references retain original dimensions');
  assert.equal((await js('directorTest.events()')).drag,0,'generating in a node cannot initiate a canvas drag');
  await js('directorTest.resolveAi()');await wait('directorTest.state().nodes[0].metadata.directorScene?.camera.lens===70 && document.querySelector("[data-director-node-preview] canvas")');
  assert.equal(await js('directorTest.state().nodes[0].metadata.directorAssistant.mode'),'scene','quick generation exits a previously saved video reverse mode');
  const built=await js('directorTest.state().nodes[0].metadata.directorScene');assert.equal(built.objects.length,requested.当前场景.objects.length+1);assert.equal(built.objects.at(-1).name,'AI 布景桌');assert.deepEqual([built.width,built.height],[requested.固定输出画幅.width,requested.固定输出画幅.height]);
  assert.equal(await js('document.querySelector("[data-director-editor]")'),null,'validated scene is applied directly to the current node without opening a modal');assert.equal(await js('document.querySelector("[data-director-node] details").open'),false);
  await screenshot('oneyes-director-built-light.png');await js('directorTest.theme(true)');await screenshot('oneyes-director-built-dark.png');await js('directorTest.theme(false)');
  await click('打开导演台');await wait('document.querySelector("[data-director-viewport] canvas")');assert.equal(await js('directorTest.state().nodes[0].metadata.directorScene.objects.at(-1).name'),'AI 布景桌','manual editor opens the finished scene only on explicit request');await click('Close');await wait('!document.querySelector("[data-director-editor]")');
  await click('撤销布景');const source=await js('directorTest.state().nodes[0].metadata.directorScene');assert.deepEqual(source.objects,requested.当前场景.objects);assert.deepEqual(source.camera,requested.当前场景.camera,'direct build can be undone without opening the editor');
  await js('directorTest.reply("invalid JSON")');await click('生成布景');await wait('document.body.textContent.includes("模型未返回完整 JSON")');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),source);
  await js('directorTest.reply(JSON.stringify({summary:"取消结果",scene:{camera:{lens:85}}}),true)');await click('生成布景');await wait(`directorTest.ai().length===${count+3}`);await click('取消生成');await js('directorTest.resolveAi()');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),source,'cancelled results never apply or reopen the editor');
  await js('directorTest.reply(JSON.stringify({summary:"旧场景",scene:{camera:{lens:85}}}),true)');await click('生成布景');await wait(`directorTest.ai().length===${count+4}`);const shared={...source,camera:{...source.camera,lens:35}};await js(`directorTest.remote(${JSON.stringify(shared)});directorTest.resolveAi()`);await wait('document.body.textContent.includes("场景已变化，生成结果未覆盖新修改")');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),shared,'late generation cannot overwrite collaborator edits');await js(`directorTest.remote(${JSON.stringify(source)})`);
  await click('参考：构图参考');await input('');
  await js('directorTest.reply(JSON.stringify({summary:"过时参考",scene:{camera:{lens:85}}}),true)');await click('生成布景');
  await wait(`directorTest.ai().length===${count+5}`);assert.equal((await js('directorTest.ai().at(-1)')).references.length,0,'unchecked image is not transmitted');
  await js('directorTest.changeInput();directorTest.resolveAi()');await wait('document.body.textContent.includes("连接内容或提示词已变化")');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),source);assert.equal(await js(`document.querySelector('[aria-label="导演台 AI 草稿"]')`),null);
  assert.equal(await js('directorTest.ai().length'),count+5,'each explicit build submits once; errors, cancellation and stale results never retry');assert.equal(await js('document.querySelector("[data-director-editor]")'),null);
  const animation={summary:'连线动作预演',shots:[{name:'推进',duration:3,keyframes:[{time:3,scene:{camera:{lens:65},objects:[{id:source.objects[0].id,position:[1,0,0]}]}}]},{name:'拉远',duration:1,keyframes:[{time:1,scene:{camera:{lens:35}}}]}]};
  await js(`Array.from(document.querySelectorAll('[data-director-node] .ant-segmented-item')).find(item=>item.textContent==='预演').click();directorTest.reply(${JSON.stringify(JSON.stringify(animation))},true)`);
  await click('生成预演');await wait(`directorTest.ai().length===${count+6}`);assert.equal(await js('document.querySelector("[data-director-editor]")'),null,'animation generation stays inside the node');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),source);
  assert.match((await js('directorTest.ai().at(-1)')).prompt,/已修改为室内对白/);assert.equal(JSON.parse((await js('directorTest.ai().at(-1)')).prompt).模式,'animation');
  await js('directorTest.resolveAi()');await wait(`document.querySelector('[data-director-node-preview][data-playing="true"]') && directorTest.state().nodes[0].metadata.directorScene.shots.length===${(source.shots?.length||0)+2}`);
  const animated=await js('directorTest.state().nodes[0].metadata.directorScene');assert.deepEqual(animated.shots.slice(0,source.shots?.length||0),source.shots||[]);assert.equal(animated.shots.at(-1).name,'拉远');assert.equal(await js('document.querySelector("[data-director-editor]")'),null);
  await wait('parseFloat(document.querySelector("[data-director-preview-time]").textContent)>0');await click('暂停');await wait(`document.querySelector('[data-director-node-preview][data-playing="false"]')`);
  const settle=()=>js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await settle();const paused=await js('document.querySelector("[data-director-preview-time]").textContent');await settle();assert.equal(await js('document.querySelector("[data-director-preview-time]").textContent'),paused,'paused playback does not advance');
  const seek=async(key,text)=>{await js('document.querySelector("[aria-label=节点预演进度]").focus()');win.webContents.sendInputEvent({type:'keyDown',keyCode:key});win.webContents.sendInputEvent({type:'keyUp',keyCode:key});await wait(`document.querySelector('[data-director-preview-time]').textContent.startsWith(${JSON.stringify(text)})`);await settle();};
  await seek('Home','0.00');const firstFrame=await js('document.querySelector("[data-director-node-preview] canvas").toDataURL()');await seek('End','4.00');assert.notEqual(await js('document.querySelector("[data-director-node-preview] canvas").toDataURL()'),firstFrame,'saved camera and subject animation changes actual rendered pixels');
  const layout=await js('(()=>{const node=document.querySelector("[data-director-node]"),preview=node.querySelector("[data-director-node-preview]");return{height:node.clientHeight,scroll:node.scrollHeight,preview:preview.clientHeight}})()');assert.ok(layout.preview>0&&layout.scroll<=layout.height+1,'preview and controls fit the standard node without clipping actions: '+JSON.stringify(layout));
  await screenshot('oneyes-director-node-animation-light.png');await js('directorTest.theme(true)');await screenshot('oneyes-director-node-animation-dark.png');await js('directorTest.theme(false)');
  await click('重播');await wait(`document.querySelector('[data-director-node-preview][data-playing="true"]')`);await wait('(()=>{const time=parseFloat(document.querySelector("[data-director-preview-time]").textContent);return time>0&&time<4})()');await click('暂停');await wait(`document.querySelector('[data-director-node-preview][data-playing="false"]')`);await click('继续');await wait(`document.querySelector('[data-director-node-preview][data-playing="true"]')`);await click('暂停');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),animated,'playing, pausing, scrubbing and replay never write sampled frames to the saved scene');assert.equal(await js('directorTest.ai().length'),count+6,'preview controls never submit another model request');assert.equal((await js('directorTest.events()')).drag,0,'preview controls do not drag the canvas node');
  await click('打开导演台');await wait('document.querySelector("[data-director-viewport] canvas")');await settings('object');
  await js('(()=>{const field=document.querySelector("input[aria-label=物体名称]");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,"人工微调的人物");field.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await wait('directorTest.state().nodes[0].metadata.directorScene.objects[0].name==="人工微调的人物"');await click('撤销');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),animated,'manual details can be undone independently of direct animation generation');
  await click('Close');await wait('!document.querySelector("[data-director-editor]")');await click('撤销预演');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),source,'direct animation is undoable from the node');await js('directorTest.clearInputs()');
 };
 const verifyModelDetails=async()=>{
  await wait('!document.querySelector(".ant-modal-wrap")');
  const original=await js('directorTest.state().nodes[0].metadata.directorScene');
  await js('directorTest.configure(1536,864)');await click('打开导演台');await wait('document.querySelector("[data-director-viewport] canvas")');await settings('object');
  await js('Array.from(document.querySelectorAll("aside summary")).find(item=>item.textContent==="外观与服装").click()');
  const choose=async(label,text)=>{const selector=`.ant-select:has([aria-label="${label}"])`;await js(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:"center",inline:"nearest"});resolve();})))`);try{await pointerClick(selector);}catch(error){console.error('MODEL_CONTROL_LAYOUT',label,await js(`(()=>{const target=document.querySelector(${JSON.stringify(selector)}),rect=target.getBoundingClientRect();return{rect:rect.toJSON(),hit:document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)?.outerHTML,aside:target.closest('aside').getBoundingClientRect().toJSON(),visible:target.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})}})()`));throw error;}await wait(`Array.from(document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')).some(item=>item.textContent.trim()===${JSON.stringify(text)})`);await js(`Array.from(document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')).find(item=>item.textContent.trim()===${JSON.stringify(text)}).click()`);};
  await choose('人物发型','长发');await wait('directorTest.state().nodes[0].metadata.directorScene.objects[0].appearance?.hairStyle==="long"');
  await js('(()=>{const field=document.querySelector("input[aria-label=人物肤色]");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,"#a77954");field.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await wait('directorTest.state().nodes[0].metadata.directorScene.objects[0].appearance.skin==="#a77954"');await click('撤销');assert.equal(await js('directorTest.state().nodes[0].metadata.directorScene.objects[0].appearance.skin'),undefined);assert.equal(await js('directorTest.state().nodes[0].metadata.directorScene.objects[0].appearance.hairStyle'),'long');await click('重做');
  await choose('人物姿态','招手');await wait('directorTest.state().nodes[0].metadata.directorScene.objects[0].pose==="wave"');
  await js('Array.from(document.querySelectorAll("aside summary")).find(item=>item.textContent==="精细调姿").click()');await choose('人物关节','左腕');
  await js('(()=>{const field=document.querySelector("input[aria-label=\\"关节旋转（度） Y\\"]");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,"25");field.dispatchEvent(new Event("input",{bubbles:true}));})()');await wait('directorTest.state().nodes[0].metadata.directorScene.objects[0].joints.leftWrist[1]===25');
  await screenshot('oneyes-director-character-light.png');await js('directorTest.theme(true)');await screenshot('oneyes-director-character-dark.png');await js('directorTest.theme(false)');
  const subject=await js('directorTest.state().nodes[0].metadata.directorScene.objects[0]');await click('锁定'+subject.name);assert.equal(await js('document.querySelector("input[aria-label=人物肤色]").disabled'),true);await click('解锁'+subject.name);
  await choose('添加物体','沙发');await wait('directorTest.state().nodes[0].metadata.directorScene.objects.at(-1).kind==="sofa"');await click('撤销');assert.equal(await js('directorTest.state().nodes[0].metadata.directorScene.objects.length'),2,'new compound props participate in undo');
  await js('directorTest.modelGallery()');await screenshot('oneyes-director-model-gallery.png');
  await choose('快速布景','会客室访谈');await wait('directorTest.state().nodes[0].metadata.directorScene.objects.some(item=>item.kind==="sofa") && directorTest.state().nodes[0].metadata.directorScene.objects[0].pose==="sit"');await screenshot('oneyes-director-lounge.png');
  await click('Close');await wait('!document.querySelector(".ant-modal-wrap")');await js(`directorTest.remote(${JSON.stringify(original)})`);
 };
 const verifyAssistant=async()=>{
  const original=await js('directorTest.state().nodes[0].metadata.directorScene');
  const input=async(label,value)=>js(`(()=>{const field=document.querySelector('input[aria-label=${JSON.stringify(label)}],textarea[aria-label=${JSON.stringify(label)}]');const prototype=field.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(prototype,'value').set.call(field,${JSON.stringify(String(value))});field.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const mode=async(text)=>{await js(`Array.from(document.querySelectorAll('[data-director-assistant] .ant-segmented-item')).find(item=>item.textContent===${JSON.stringify(text)}).click()`);await wait(`document.querySelector('[data-director-assistant] .ant-segmented-item-selected')?.textContent===${JSON.stringify(text)}`);};
  await js('document.querySelector("[data-director-assistant] summary").click()');await mode('调整场景');await input('导演台 AI 提示词','暖色逆光，85mm 反打');
  const scenePlan={summary:'暖光反打',scene:{camera:{lens:85},light:{fill:2}}};await js(`directorTest.reply(${JSON.stringify(JSON.stringify(scenePlan))})`);await click('生成场景草稿');await wait('document.body.textContent.includes("AI 草稿已就绪")');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),original,'AI replies must remain drafts until explicit application');
  await click('预览 AI 草稿');await wait('document.body.textContent.includes("AI 草稿预览")');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),original);
  await click('应用 AI 草稿');await wait('directorTest.state().nodes[0].metadata.directorScene.camera.lens===85');await click('撤销');await wait(`directorTest.state().nodes[0].metadata.directorScene.camera.lens===${original.camera.lens}`);assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),original);
  const plan={summary:'推进与挥手',shots:[{name:'AI 推进',duration:1,keyframes:[{time:1,scene:{camera:{lens:70}}}]}]};await mode('制作动画');await js(`directorTest.reply(${JSON.stringify(JSON.stringify(plan))})`);await click('生成动画草稿');await wait('document.body.textContent.includes("AI 草稿已就绪")');await click('预览 AI 草稿');await wait('document.querySelector("[data-director-time]")?.textContent.startsWith("1.00")');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),original);await screenshot('oneyes-director-ai-animation.png');await click('应用 AI 草稿');await wait(`directorTest.state().nodes[0].metadata.directorScene.shots.length===${original.shots.length+1}`);await click('撤销');await wait(`directorTest.state().nodes[0].metadata.directorScene.shots.length===${original.shots.length}`);
  await mode('调整场景');await js(`directorTest.reply(${JSON.stringify(JSON.stringify(scenePlan))},true)`);await click('生成场景草稿');await wait('document.body.textContent.includes("取消 AI 操作")');await click('35 mm');await wait('directorTest.state().nodes[0].metadata.directorScene.camera.lens===35');await js('directorTest.resolveAi()');await wait('document.body.textContent.includes("场景已变化")');assert.equal(await js('Array.from(document.querySelectorAll("button")).find(button=>button.textContent==="应用 AI 草稿").disabled'),true);await click('丢弃草稿');await click('撤销');await wait(`directorTest.state().nodes[0].metadata.directorScene.camera.lens===${original.camera.lens}`);
  await js(`directorTest.reply(${JSON.stringify(JSON.stringify(scenePlan))},true)`);const calls=await js('directorTest.ai().length');await click('生成场景草稿');await wait('document.body.textContent.includes("取消 AI 操作")');await click('取消 AI 操作');await js('directorTest.resolveAi()');await wait('!document.body.textContent.includes("取消 AI 操作")');assert.equal(await js('directorTest.ai().length'),calls+1);assert.equal(await js('document.querySelector("[aria-label=\\"导演台 AI 草稿\\"]")'),null);assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),original);
  await js('directorTest.video()');await mode('视频反推');await input('视频参考帧数量',3);await click('提取参考帧');await wait('document.body.textContent.includes("已选 3 / 3 帧")');
  assert.equal(await js('document.querySelectorAll("[data-director-assistant] img").length'),3);await js('Promise.all(Array.from(document.querySelectorAll("[data-director-assistant] img"),image=>image.decode()))');assert.deepEqual(await js('Array.from(document.querySelectorAll("[data-director-assistant] img")).map(image=>[image.naturalWidth,image.naturalHeight])'),[[96,64],[96,64],[96,64]]);
  await js('document.querySelector("[data-director-assistant] .ant-checkbox-input").click()');await wait('document.body.textContent.includes("已选 2 / 3 帧")');
  const reverse={summary:'抽样视频分析',prompt:'鲜艳抽象几何在画面中移动，固定镜头。\n前景是高饱和色块，背景有细小几何纹理；保留各色块的轮廓与空间关系。\n按所选帧时间描述可见的位置差异，不能确认的中间轨迹不补写。',negativePrompt:'保持色块与背景布局，避免时序闪烁和无依据跳切。',shots:[{start:0,end:1,description:'几何色块分布在前景，背景保留细线纹理；光色饱和。',camera:'固定构图；两张抽样帧不足以确认连续运镜。',action:'0.33s 与 0.67s 色块的位置有差异，中间轨迹待确认。',prompt:'抽象几何运动，固定构图，保留色块轮廓与纹理。\n动作仅采用参考帧中可确认的位置变化，不添加新的物体。'}],uncertainties:['未读取音轨','两帧之间是否发生转场、原始帧率与焦距无法确认']};await js(`directorTest.reply(${JSON.stringify(JSON.stringify(reverse))})`);const reverseCalls=await js('directorTest.ai().length');await click('反推视频提示词');await wait(`directorTest.ai().length===${reverseCalls+1} && !document.body.textContent.includes("取消 AI 操作") && directorTest.state().nodes[0].metadata.directorAssistant?.reverse?.summary==="抽样视频分析"`);
  const requests=await js(`directorTest.ai().slice(${reverseCalls})`);assert.equal(requests.length,1,'one explicit reverse action submits one model request');const request=requests[0];assert.equal(request.references?.length,2);assert.equal(request.model,'fixture-text');assert.ok(request.references.every(reference=>reference.startsWith('data:image/png;base64,')));assert.equal(JSON.parse(request.prompt).完整视频时长,1);await screenshot('oneyes-director-video-reverse.png');
  await js('document.querySelector("[aria-label=逐镜头详细反推] summary").click()');await wait('document.querySelector("textarea[aria-label=\\"镜头 1 生成提示词\\"]").checkVisibility()');
  assert.equal(await js('document.querySelector("textarea[aria-label=\\"镜头 1 生成提示词\\"]").value'),reverse.shots[0].prompt);
  assert.ok(await js('document.querySelector("[aria-label=逐镜头详细反推]").textContent.includes("0.33s 与 0.67s")'),'detailed action evidence remains readable');
  const edited=reverse.shots[0].prompt+'\n逐镜头编辑已保存：保留原始色彩。';await input('镜头 1 生成提示词',edited);await wait(`directorTest.state().nodes[0].metadata.directorAssistant.reverse.shots[0].prompt===${JSON.stringify(edited)}`);
  const preserved=await js('directorTest.state().nodes[0].metadata.directorAssistant.reverse');await js(`directorTest.reply(${JSON.stringify(JSON.stringify({...reverse,shots:[{...reverse.shots[0],prompt:''}]}))})`);await click('反推视频提示词');await wait('document.body.textContent.includes("视频反推镜头时间或内容无效") && !document.body.textContent.includes("取消 AI 操作")');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorAssistant.reverse'),preserved,'an incomplete new result must preserve the previous detailed text');
  await click('加入画布文本');await wait('directorTest.state().nodes.some(node=>node.title==="视频反推 · 提示词")');const exported=await js('directorTest.state().nodes.find(node=>node.title==="视频反推 · 提示词").metadata.content');
  for(const text of [reverse.prompt,reverse.negativePrompt,reverse.shots[0].description,reverse.shots[0].camera,reverse.shots[0].action,edited,...reverse.uncertainties])assert.ok(exported.includes(text),'export must retain every detailed field');
  await click('用于制作动画');await wait('document.querySelector("[data-director-assistant] .ant-segmented-item-selected")?.textContent==="制作动画"');assert.equal(await js('document.querySelector("textarea[aria-label=\\"导演台 AI 提示词\\"]").value'),exported);
  await js('directorTest.removeVideo()');await mode('调整场景');await js('document.querySelector("[data-director-assistant] summary").click()');
  assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),original);
 };
 try{
  await win.loadURL(process.argv[2]);await wait('window.directorTest && document.querySelector("button")');
  const webgl=await js('(()=>{const gl=document.createElement("canvas").getContext("webgl2");if(gl)gl.getExtension("WEBGL_lose_context")?.loseContext();return Boolean(gl);})()');
  if (process.env.CANVAS_DIRECTOR_UPSTREAM_ONLY) {
   win.webContents.debugger.attach('1.3');
   try { await phase('upstream-director',()=>verifyUpstreamDirector({win,wait,js,restore:process.env.CANVAS_DIRECTOR_TEST_PHASE==='restore',webgl,screenshot})); }
   finally { win.webContents.debugger.detach(); }
   assert.deepEqual(external,[]);
   app.exit(0);
   return;
  }
  if(!webgl){
   assert.ok(process.env.CI && process.platform==='darwin' && process.arch==='x64','real WebGL is required outside the known GPU-less Intel Mac runner');
   assert.match(app.getGPUFeatureStatus().webgl,/disabled|unavailable/,'runner must explicitly report unavailable graphics');
   if(process.env.CANVAS_DIRECTOR_TEST_PHASE==='restore'){
    const state=await js('directorTest.state()');assert.equal(state.nodes[0].metadata.directorScene.camera.lens,85);assert.equal(state.nodes[0].metadata.directorScene.shots.length,1);assert.equal(state.nodes.filter(n=>n.type==='image').length,0);
   }else{
    assert.deepEqual(await js('directorTest.validation()'),{independent:true,invalid:4});await js('directorTest.configure()');
   }
   await click('打开导演台');await wait('document.body.textContent.includes("无法启动三维视窗")');
   await step('导出');assert.equal(await js('Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==="输出取景图").disabled'),true);
   await phase('editing',verifyEditing);await phase('scene-exchange',verifySceneExchange);await phase('assistant',verifyAssistant);await wait('document.body.textContent.includes("无法启动三维视窗")');await settings('camera');await click('85 mm');await wait('directorTest.state().nodes[0].metadata.directorScene.camera.lens===85');
   await js('directorTest.save()');await verifyDismissal();await js('document.querySelector("button[aria-label=Close]").click()');await wait('!document.querySelector("[data-director-editor]")');
   await click('打开导演台');await wait('document.body.textContent.includes("无法启动三维视窗")');await settings('camera');assert.equal(await js('document.querySelector("input[aria-label=镜头焦距]").value'),'85');
   await js('directorTest.switch()');await wait('!document.querySelector("[data-director-editor]")');
   assert.deepEqual(external,[]);console.log('DIRECTOR_NO_GPU_OK: Intel CI VM explicitly lacks WebGL; local bundle, actionable notice, disabled export, scene/lens persistence, native-process restart and project isolation verified. Real rendering remains covered on the other five runners.');app.exit(0);return;
  }
  if(process.env.CANVAS_DIRECTOR_TEST_PHASE==='restore'){
   const state=await js('directorTest.state()');assert.equal(state.nodes.find(n=>n.id==='director').metadata.directorScene.camera.lens,85);assert.equal(state.nodes.filter(n=>n.type==='image').length,2);
   assert.equal(state.nodes[0].metadata.directorScene.shots[0].keyframes.length,1);assert.deepEqual(await js('directorTest.savedMotion()'),[50,67.5,85],'independent stage and animation keys must survive a native process restart');
   assert.match(state.nodes[0].metadata.directorAssistant.reverse.prompt,/鲜艳抽象几何/);assert.match(state.nodes[0].metadata.directorAssistant.reverse.shots[0].prompt,/逐镜头编辑已保存/);assert.equal(state.nodes[0].metadata.directorAssistant.reverseSource.times.length,2,'reverse result and sampled source attribution survive restart');
   const image=await js('directorTest.image()');assert.equal(image.width,321);assert.equal(image.height,197);assert.ok(image.colors>30);
   await click('打开导演台');await wait('document.querySelector("[data-director-viewport] canvas")');await settings('camera');assert.equal(await js('document.querySelector("input[aria-label=镜头焦距]").value'),'85');assert.equal(state.nodes[0].metadata.directorScene.shots.length,1);await verifyDismissal();
   await verifyEditing();assert.equal(await js('directorTest.state().nodes[0].metadata.directorScene.shots.length'),2,'adding a shot after restart preserves the saved shot');
   await js('directorTest.switch()');await wait('!document.querySelector("[data-director-editor]")');assert.equal((await js('directorTest.state()')).projectId,'B');
   console.log('DIRECTOR_RESTART_OK: scene/lens, independent stage snapshots and animated keyframes, original PNG storage, project isolation');
  }else{
   assert.deepEqual(await js('directorTest.validation()'),{independent:true,invalid:4});
   const runtime=await js('directorTest.runtime()');assert.deepEqual(runtime.sizes,[[317,191],[317,191]]);assert.equal(runtime.differs,true);assert.equal(runtime.portraitControls,true);assert.equal(runtime.cleanExport,true,'guides and selection must not leak into PNG');assert.equal(runtime.visibility,true);assert.ok(Math.abs(runtime.grounded)<0.01,'ground uses actual geometry bounds');assert.equal(runtime.lock,true);assert.equal(runtime.focused,true);assert.match(runtime.reason,/不会自动降低分辨率/);
   await phase('model-labels',verifyModelLabels);await phase('quick-setup',verifyQuickSetup);await phase('model-details',verifyModelDetails);
   await js('directorTest.configure()');await click('打开导演台');await wait('document.querySelector("[data-director-viewport] canvas") && !Array.from(document.querySelectorAll("button")).find(b=>b.textContent.trim()==="下一步：排镜头").disabled');
   await js('(()=>{const status=document.createElement("span");status.id="independent-animation";status.className="animate-pulse";status.textContent="其他任务处理中";document.body.append(status)})()');
   await step('排镜头');await step('布景');await js('document.querySelector("#independent-animation").remove()');
   await phase('operations',verifyOperations);await phase('editing',verifyEditing);await phase('scene-exchange',verifySceneExchange);await phase('timeline',verifyTimeline);await phase('assistant',verifyAssistant);await phase('remote-scene',verifyRemote);
   const sequence=await js('directorTest.sequence()');assert.equal(sequence.progress,4);assert.deepEqual(sequence.sizes,[[317,191],[317,191],[193,311],[193,311]]);
   await click('输出取景图');await wait('directorTest.state().nodes.filter(n=>n.type==="image").length===1 && document.body.textContent.includes("已保存到画布")');
   await step('布景');await screenshot('oneyes-director-light.png');await step('排镜头');await screenshot('oneyes-director-shots.png');await step('预演');await screenshot('oneyes-director-preview.png');await step('导出');await screenshot('oneyes-director-deliver.png');
   const first=await js('directorTest.image()');assert.equal(first.width,321);assert.equal(first.height,197);assert.ok(first.colors>30);
   await click('85 mm');await wait('directorTest.state().nodes[0].metadata.directorScene.camera.lens===85');
   await click('输出取景图');await wait('directorTest.state().nodes.filter(n=>n.type==="image").length===2 && document.body.textContent.includes("已保存到画布")');
   const second=await js('directorTest.image(1)');assert.notEqual(first.hash,second.hash);const exported=await js('directorTest.state()');assert.equal(exported.connections.length,2);const images=exported.nodes.filter(n=>n.type==='image');assert.ok(images[1].position.y>=images[0].position.y+images[0].height,'repeated exports must not overlap');
   await js('directorTest.theme(true)');await wait('document.documentElement.classList.contains("dark")');
   await screenshot('oneyes-director-dark.png');
   await verifyDismissal();
   await click('记录当前场景为末帧');await wait('directorTest.state().nodes[0].metadata.directorScene.shots[0].keyframes?.length===1');
   await js('directorTest.save()');
   await click('创建生图工作流');await wait('directorTest.state().nodes.filter(n=>n.type==="text").length===1 && document.body.textContent.includes("已保存到画布")');
   const workflow=await js('directorTest.state()'),text=workflow.nodes.find(node=>node.type==='text'),target=workflow.nodes.find(node=>node.title==='导演台 · 待生成');
   assert.equal(target.metadata.status,'idle');assert.equal(target.metadata.generationType,'edit');assert.match(text.metadata.content,/保持人物位置/);assert.equal(workflow.connections.filter(edge=>edge.toNodeId===target.id).length,2);assert.equal(workflow.nodes.filter(node=>node.type==='image').length,4);
   await js('Array.from(document.querySelectorAll("summary")).find(item=>item.textContent==="整套分镜与序列导出").click()');await click('创建视频工作流');await wait('directorTest.state().nodes.some(node=>node.title==="导演台 · 待生成视频")');
   const video=await js('directorTest.state().nodes.find(node=>node.title==="导演台 · 待生成视频")');assert.equal(video.type,'video');assert.equal(video.metadata.status,'idle');assert.equal(video.metadata.seconds,'5');assert.equal(video.metadata.references.length,1);assert.match(video.metadata.prompt,/0s：相机/);
   await js('document.querySelector("[data-director-assistant] summary").click();directorTest.reply(JSON.stringify({summary:"迟到场景",scene:{camera:{lens:24}}}),true)');await click('生成场景草稿');await wait('document.body.textContent.includes("取消 AI 操作")');const preserved=await js('directorTest.state().nodes[0].metadata.directorScene');
   await click('Close');await wait('!document.querySelector("[data-director-editor]")');await js('directorTest.resolveAi()');await click('打开导演台');await wait('document.querySelector("[data-director-editor]")');assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'),preserved,'closing the director discards a late AI result without applying or replaying');assert.equal(await js('document.querySelector("[aria-label=\\"导演台 AI 草稿\\"]")'),null);
   console.log('DIRECTOR_3D_OK: real timeline preview without persistence, frame editing/undo, native ZIP sequence download/cancel, WebGL motion pixels and exact sizes, camera roll retention, native dismissal, light/dark, linked image/video workflows');
  }
  assert.deepEqual(external,[],'director must load fully offline');
  app.exit(0);
 }catch(error){console.error(error);console.error(await js(`JSON.stringify({objects:directorTest.state().nodes[0]?.metadata?.directorScene?.objects,fields:Array.from(document.querySelectorAll('aside input')).map(field=>({label:field.getAttribute('aria-label'),value:field.value,disabled:field.disabled}))})`).catch(()=>''));app.exit(1);}
}).catch(error=>{console.error(error);app.exit(1);});
