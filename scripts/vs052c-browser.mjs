import {MongoMemoryReplSet} from 'mongodb-memory-server';
import {chromium} from 'playwright';
import {spawn} from 'node:child_process';
import mongoose from 'mongoose';
import {setTimeout as delay} from 'node:timers/promises';

const rs = await MongoMemoryReplSet.create({instanceOpts:[{port:31013}],replSet:{count:1}});
const uri=rs.getUri('test');
const server=spawn('node',['node_modules/next/dist/bin/next','start','-H','localhost','-p','3053'],{
  stdio:'inherit',env:{...process.env,MONGODB_URI:uri,ADMIN_PASSWORD:'isolated-local-only',TELEGRAM_BOT_TOKEN:'',TELEGRAM_CHAT_ID:'',GROQ_API_KEY:'dummy'}
});
const url='http://localhost:3053';
let browser;
try {
  await mongoose.connect(uri);
  await mongoose.connection.collection('reviews').insertMany(Array.from({length:61},(_,i)=>({
    name:'Анна '+i,text:'Дуже задоволена результатом. Майстриня уважна й турботлива. У студії затишно, процедура пройшла швидко. Дякую! '.repeat(7),
    createdAt:new Date(Date.UTC(2026,11,25)-i*1000),source:'Сайт',isApproved:i<31
  })));
  await delay(6500);
  browser=await chromium.launch();
  const page=await browser.newPage();
  await page.route('**/*',r=>r.request().url().startsWith(url+'/')?r.continue():r.abort());
  for(const [width,height] of [[1440,900],[390,844],[320,568]]){
    await page.setViewportSize({width,height});
    for(const locale of ['ru','en','']){
      await page.goto(url+'/'+locale+'#reviews',{waitUntil:'domcontentloaded'});
      await page.waitForSelector('#reviews .glass h3');
      await page.evaluate(()=>document.querySelector('#reviews .glass').parentElement.scrollIntoView({block:'center',behavior:'instant'}));
      await page.waitForTimeout(1000);
      console.log(locale,width,await page.locator('#reviews .glass h3').count());
      await page.screenshot({path:'shots/'+(locale||'uk')+width+'.png'});
    }
  }
} finally {
  await browser?.close();
  server.kill();
  await mongoose.disconnect();
  await rs.stop();
}
