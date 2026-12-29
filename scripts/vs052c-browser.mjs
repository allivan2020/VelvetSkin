import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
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
      const cards = page.locator('#reviews .glass h3');
      assert.ok(await cards.count() <= 5);
      assert.equal(await page.locator('#reviews .glass.cursor-grab').count(), 1);
      assert.equal(await page.locator('#reviews button[aria-label] + div > .rounded-full').count(), 7);
      console.log(locale,width,await cards.count());
      await page.screenshot({path:'shots/'+(locale||'uk')+width+'.png'});
      if (!locale && width === 390) {
        await page.locator('#reviews .glass.cursor-grab button').click();
        const dialog = page.locator('[aria-labelledby="full-review-title"]');
        await dialog.waitFor();
        await page.waitForTimeout(500);
        await page.screenshot({path:'shots/full-review.png'});
        await page.keyboard.press('Escape');
        await dialog.waitFor({state:'detached'});
      }
    }
  }
  const active = page.locator('#reviews .glass.cursor-grab h3');
  const next = page.getByRole('button',{name:/Наступний відгук|Next review|Следующий отзыв/});
  const prev = page.getByRole('button',{name:/Попередній відгук|Previous review|Предыдущий отзыв/});
  const at = async i => {
    await page.waitForFunction(n => document.querySelector('#reviews .glass.cursor-grab h3')?.textContent === 'Анна '+n,i,{timeout:5000});
    assert.ok(await page.locator('#reviews .glass h3').count() <= 5);
    assert.ok(await page.locator('#reviews .scale-125').count() <= 1);
  };
  await prev.click();
  await at(30);
  await next.click();
  await at(0);
  let dropped = false;
  await page.route('**/api/reviews?cursor=*', async route=>{
    if (!dropped) { dropped = true; await route.abort(); }
    else await route.continue();
  });
  for(let i=1;i<=9;i++){await next.click();await at(i);}
  const retry=page.locator('#reviews [role="alert"] button');
  await retry.waitFor({timeout:5000});
  assert.equal(await active.innerText().then(s=>s.toLowerCase()),'анна 9');
  await retry.click();
  await retry.waitFor({state:'detached'});
  for(let i=10;i<=31;i++){await next.click();await at(i%31);}
  console.log('PASS page boundary, network recovery and wrap');
  const login=await page.request.post(url+'/api/auth/login',{data:{password:'isolated-local-only'}});
  assert.equal(login.status(),200);
  await page.setViewportSize({width:1440,height:900});
  await page.goto(url+'/admin');
  await page.getByRole('button',{name:'Відгуки',exact:true}).click();
  const more=page.getByRole('button',{name:'Завантажити ще'});
  const deletes=page.getByRole('button',{name:'Видалити',exact:true});
  await more.click();
  await deletes.nth(59).waitFor();
  await more.click();
  await deletes.nth(60).waitFor();
  const last=page.locator('.grid > div').filter({hasText:'Анна 60'}).last();
  await last.scrollIntoViewIfNeeded();
  const scroll=await page.evaluate(()=>window.scrollY);
  let patches=0;
  await page.route('**/api/admin/reviews*',async route=>{
    if(route.request().method()==='PATCH' && ++patches===1){
      await route.fetch();
      await route.abort();
    }else await route.continue();
  });
  await last.getByText('Схвалити').click();
  await last.getByText('Приховати').waitFor();
  assert.equal(patches,1);
  assert.equal(await deletes.count(),61);
  assert.ok(Math.abs(await page.evaluate(()=>window.scrollY)-scroll)<100);
  await page.screenshot({path:'shots/crm.png'});
  await last.getByText('Приховати').click();
  await last.getByText('Схвалити').waitFor();
  await deletes.last().click();
  await page.getByText('Так, видалити').click();
  await deletes.nth(60).waitFor({state:'detached'});
  assert.equal(await deletes.count(),60);
  console.log('PASS CRM page three, lost PATCH response, hide, delete');
  await browser.close();
  const legacy=await promisify(execFile)('node',['--import','tsx','scripts/vs051b-reviews-handlers.test.ts'],{
    env:{...process.env,VS051B_BASE_URL:url}
  });
  console.log(legacy.stdout);
} finally {
  await browser?.close();
  server.kill();
  await mongoose.disconnect();
  await rs.stop();
}
