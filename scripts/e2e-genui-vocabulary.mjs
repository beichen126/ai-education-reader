import assert from 'node:assert/strict'
import {launchBrowser} from './e2e-browser.mjs'
import {seedAndBoot,msg} from './e2e-fixture.mjs'
const browser=await launchBrowser()
try {
 const page=await browser.newPage({viewport:{width:1280,height:900}}),tts=[],errors=[]
 await page.addInitScript(()=>{const AudioBase=window.Audio;window.Audio=class extends AudioBase{constructor(...args){super(...args);window.__speechAudio=this}}})
 page.on('pageerror',e=>errors.push(e.message))
 const pcm=Buffer.alloc(16000*2*10),wav=Buffer.alloc(44+pcm.length)
 wav.write('RIFF');wav.writeUInt32LE(36+pcm.length,4);wav.write('WAVE',8);wav.write('fmt ',12);wav.writeUInt32LE(16,16);wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(16000,24);wav.writeUInt32LE(32000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(pcm.length,40)
 await page.route('https://api.deepseek.com/v1/tools/tts',async route=>{
  assert.equal(route.request().headers().authorization,'Bearer ds-word-test')
  tts.push(route.request().postDataJSON());await route.fulfill({contentType:'audio/wav',body:wav})
 })
 let chatCalls=0
 await page.route('**/chat/completions',route=>{chatCalls++;return route.abort()})
 const germanIpa='/t͡saɪ̯t/'
 const spec={schema:'reader-vocabulary',title:'单词学习',items:[
  {type:'vocabulary',word:'analytics',phonetic:'/ˌænəˈlɪtɪks/',meaning:'n. 数据分析；分析学',example:'We use analytics to understand learning progress.'},
  {type:'vocabulary',word:'Zeit',phonetic:germanIpa,meaning:'时间，比较 Pferd /p͡feːɐ̯t/',example:'Das Pferd läuft schnell.',lang:'de-DE'},
 ]}
 await seedAndBoot(page,{convs:[{id:'word-chat',title:'Word cards',createdAt:1,updatedAt:1,messages:[msg('word-answer','assistant','```dsh-ui\n'+JSON.stringify(spec)+'\n```')]}],settings:{lastConversationId:'word-chat',appearance:'dark',speechVoice:'tide',englishSpeechRate:0.75,speechRepeatCount:2,apiBaseUrl:'https://other.example/v1',apiKey:'other-key',model:'text-only-model',apiProfiles:JSON.stringify([{id:'ds',name:'DeepSeek',config:{apiBaseUrl:'https://api.deepseek.com',apiKey:'ds-word-test',model:'deepseek-flash',visionCapability:'auto'}}])}})
 const card=page.getByTestId('genui-word-card').filter({hasText:'analytics'})
 await card.getByText('analytics',{exact:true}).waitFor()
 await card.getByText('/ˌænəˈlɪtɪks/',{exact:true}).waitFor()
 assert.equal(tts.length,0,'no autoplay')
 assert.equal(await card.locator('select').count(),0)
 assert.equal(await card.getByRole('button').count(),1)
 assert.ok(parseFloat(await card.getByText('analytics',{exact:true}).evaluate(e=>getComputedStyle(e).fontSize))<=20)
 await card.getByRole('button',{name:'朗读单词 analytics',exact:true}).click()
 await page.locator('[data-testid="read-aloud-pause"]').waitFor()
 assert.equal(tts.length,1);assert.equal(tts[0].text,'analytics');assert.equal(tts[0].voice_id,'tide')
 await card.getByRole('button',{name:'停止单词朗读',exact:true}).click()
 assert.equal(await page.locator('[data-testid="read-aloud-player"]').count(),0)
 await card.getByRole('button',{name:'朗读单词 analytics',exact:true}).click()
 await page.locator('[data-testid="read-aloud-pause"]').waitFor()
 assert.equal(tts.length,1,'replay does not request API')
 await page.evaluate(()=>window.__speechAudio.dispatchEvent(new Event('ended')))
 await page.locator('[data-testid="read-aloud-repeat"]').getByText('第 2 / 2 遍',{exact:true}).waitFor()
 await page.evaluate(()=>window.__speechAudio.dispatchEvent(new Event('ended')))
 await card.getByRole('button',{name:'朗读单词 analytics',exact:true}).waitFor()
 await page.getByRole('button',{name:'设置',exact:true}).click()
 await page.locator('#settings-tab-general').click()
 await page.getByTestId('settings-englishSpeechRate').selectOption('1.5')
 await page.getByRole('checkbox',{name:'循环播放',exact:true}).click()
 await page.waitForFunction(()=>document.querySelector('input[aria-label="循环播放"]')?.checked)
 await page.getByRole('textbox',{name:'所在地',exact:true}).fill('杭州')
 await page.getByRole('textbox',{name:'所在地',exact:true}).blur()
 await page.getByRole('dialog').screenshot({path:'tmp/settings-general-clean.png'})
 await page.keyboard.press('Escape')
 await card.getByRole('button',{name:'朗读单词 analytics',exact:true}).click()
 await page.locator('[data-testid="read-aloud-pause"]').waitFor()
 for(let i=2;i<=4;i++){await page.evaluate(()=>window.__speechAudio.dispatchEvent(new Event('ended')));await page.locator('[data-testid="read-aloud-repeat"]').getByText('循环 · 第 '+i+' 遍',{exact:true}).waitFor()}
 assert.equal(tts.length,1,'loops reuse audio')
 await card.getByRole('button',{name:'停止单词朗读',exact:true}).click()
 await page.reload({waitUntil:'networkidle'})
 await card.getByText('analytics',{exact:true}).waitFor()
 assert.equal(await card.locator('select').count(),0)
 await card.getByRole('button',{name:'朗读单词 analytics',exact:true}).click()
 await page.locator('[data-testid="read-aloud-pause"]').waitFor();assert.equal(tts.length,1,'refresh retains audio cache')
 await card.getByRole('button',{name:'停止单词朗读',exact:true}).click()
 await page.screenshot({path:'tmp/vocabulary-desktop.png'})
 await page.setViewportSize({width:390,height:844})
 const german=page.getByTestId('genui-word-card').filter({hasText:'Zeit'})
 const phonetic=german.getByText(germanIpa,{exact:true})
 await phonetic.waitFor()
 await page.getByText('查看 UI 源码',{exact:true}).click()
 const source=page.locator('details[open] pre').filter({hasText:germanIpa})
 await source.waitFor()
 const browserSession=await page.context().newCDPSession(page)
 await browserSession.send('DOM.enable')
 await browserSession.send('CSS.enable')
 const {root}=await browserSession.send('DOM.getDocument')
 for(const [locator,family,key] of [[phonetic,'Reader Phonetic','phonetic'],[source,'Reader Phonetic Mono','source']]){
  await locator.evaluate(async (element,{family,key})=>{
   await document.fonts.load(`16px "${family}"`,'p͡feːɐ̯t t͡saɪ̯t')
   element.setAttribute('data-font-check',key)
  },{family,key})
  const {nodeId}=await browserSession.send('DOM.querySelector',{nodeId:root.nodeId,selector:`[data-font-check="${key}"]`})
  const {fonts}=await browserSession.send('CSS.getPlatformFontsForNode',{nodeId})
  assert.ok(fonts.some(font=>font.familyName===family && font.isCustomFont && font.glyphCount>0),JSON.stringify(fonts))
 }
 assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
 await page.screenshot({path:'tmp/vocabulary-mobile.png'})
 assert.equal(chatCalls,0,'word controls do not send chat messages')
 assert.deepEqual(errors,[])
 console.log('PASS vocabulary word/IPA/meaning, explicit playback, official DS key, voice, live speed, finite repeats, loop, persisted audio cache, stop and mobile layout')
} finally {await browser.close()}
