import { DiscoveryPolicy } from '@medo-radar/shared';
import { BuyerInquiry, type CaseContext } from '../src/leads/buyer-inquiry.service';
import { BuyerResearch } from '../src/leads/outreach.research';
import { jobOnly, ScanBatch, type Material } from '../src/leads/outreach.rules';
import { FakeLlm } from './helpers';

const now = new Date('2026-12-12T03:00:00.000Z');
const domain = 'northline.example.org';
const home = 'https://' + domain + '/';
const portal = 'https://partners.' + domain + '/connect';
const anchor = 'Northline now records video tutorials each week for its distributors.';
const original: Material = {
  ref:'m1', origin:'web:one', url:home+'news/workshops', platform:'web', kind:'搜索摘要', text:anchor, title:'News',
  author:'', language:'en', publishedAt:null, fetchedAt:now.toISOString(), sourceId:'search', run:'r', query:'', independentKey:'a',
};
const job: Material = { ...original, kind:'采购', title:'Hiring video production partners',
  url:'https://www.upwork.com/jobs/~099001?utm_source=listing', publishedAt:now.toISOString() };
const posting = '<main><article>We need a video producer for a series of technical workshops. ' +
  'We need to re-record the introduction of each episode within two days.</article>';
const proposal = '<button>Submit a proposal</button>';
const fields = '<input name="name"><textarea name="message"></textarea><button>Send</button>';
const contact = '<section><h2>Technology partnerships</h2><form>' + fields + '</form></section>';

function pages(html: (url:string) => string) {
  const research = new BuyerResearch(...[{}, {}, {}] as ConstructorParameters<typeof BuyerResearch>);
  research.fetchPage = jest.fn(async (url:string) => ({ url, html:html(url) }));
  return research;
}

/** 只用合成网页、内存断点与模拟动作。测试期间没有供应商客户端或可提交表单的方法。 */
function fixture(primary: Material, research: BuyerResearch, moves: Record<string,string>[]) {
  const policy = DiscoveryPolicy.parse({ channels:['web'], perCompany:6, maxActions:6 });
  const ctx: CaseContext = { policy, action:'fixture', runId:'task', version:1, capabilities:[],
    pageReads:new Map(), sites:new Map(), sealedSearch:true, beforeRequest:jest.fn() };
  const memory = new Map<string,unknown>();
  const store = {
    getState:async (scope:string,key:string,fallback:unknown) => memory.get(scope+':'+key) ?? fallback,
    setState:async (scope:string,key:string,value:unknown) => { memory.set(scope+':'+key,value); },
  };
  const model = new FakeLlm((_sys,user) => ({ reason:'核对', ...moves[JSON.parse(user).history.length] }));
  const strategy = { pinned:async () => ({strategy:{discovery:policy}}) };
  const inquiry = new BuyerInquiry(...[research,{},model,store,{leads:async () => []},strategy] as unknown as ConstructorParameters<typeof BuyerInquiry>);
  const scan = ScanBatch.parse({ items:[{id:'a',kind:'watch',request:anchor,reason:'识别流程'}] }).items[0];
  const run = () => inquiry.investigate({primary,subject:'post:one',score:1},scan,[],[],ctx,'one');
  return { run, model, memory, ctx, input:(i:number) => JSON.parse(model.calls[i].user) };
}

test('开放的委托保留可追溯的原始项目链接。普通招聘和冒用域不豁免',async () => {
  expect(jobOnly(job)).toBe(false);
  expect(jobOnly({...job,url:'https://upwork.com.example.org/jobs/123'})).toBe(true);
  expect(jobOnly({...job,kind:'招聘'})).toBe(true);
  const research = pages(() => '');
  research.fetchPage = async () => ({url:'https://upwork.com/jobs/~099001/',html:posting+proposal+'</main>'});
  const flow = fixture(job,research,[{action:'decide'}]);
  const result = await flow.run();
  expect(flow.input(0).options).toEqual(expect.arrayContaining(['wait','stop','decide']));
  expect(flow.model.calls[0].opts.beforeRequest).toBe(flow.ctx.beforeRequest);
  expect(result).toMatchObject({outcome:'decide',routes:[{kind:'project',url:job.url,source:'https://upwork.com/jobs/~099001/'}]});
});

test('项目核验后第一个模型动作即中断，恢复时沿用原核验结论，不重读项目页', async () => {
  const research = pages(() => posting+'<p>Log in to apply</p>'+proposal+'</main>');
  const flow = fixture(job,research,[{action:'wait'}]);
  const select = flow.model.handler;
  flow.model.handler = () => { throw new Error('模拟限流'); };
  await expect(flow.run()).rejects.toThrow('模拟限流');
  expect(flow.memory.get('discovery_progress:one')).toMatchObject({dossier:{primaryCheck:'项目页需要登录'}});
  flow.model.handler = select;
  expect(await flow.run()).toMatchObject({outcome:'wait',routes:[]});
  expect(research.fetchPage).toHaveBeenCalledTimes(1);
});

test('搜索摘要的索引时间不能代替项目实际发布时间',async () => {
  const index = {...job,title:'Workshop video project',kind:'搜索摘要'};
  const flow = fixture(index,pages(() => posting+proposal+'</main>'),[{action:'wait'}]);
  expect(await flow.run()).toMatchObject({primaryCheck:'项目日期未核实',routes:[]});
  expect(flow.input(0).options).not.toContain('decide');
});

test.each([
  ['<p>Submit a proposal</p>','无法确认仍可提案'],
  ['<button disabled>Apply now</button>','无法确认仍可提案'],
  ['<a href="/login">Apply now</a>','无法确认仍可提案'],
  ['<a href="https://other.example.org/submit">Apply now</a>','无法确认仍可提案'],
  ['<p>Log in to submit a proposal</p>'+proposal,'项目页需要登录'],
  ['<p>This job is closed.</p>'+proposal,'项目已关闭'],
  ['<p>Do not contact us</p>'+proposal,'项目页明确拒联'],
  ['denied','项目站点限制访问'],
  ['redirect','原帖已跳转'],
])('项目页联系状态单独保留，不冒充商业合格或阻断终审（%s）', async (extra,reason) => {
  const research = pages(() => '');
  research.fetchPage = async (url) => {
    if (extra === 'denied') throw new Error('HTTP 403 private-detail');
    return {url:extra==='redirect' ? 'https://www.upwork.com/jobs/another' : url,html:posting+extra+'</main>'};
  };
  const flow = fixture(job,research,[{action:'decide'}]);
  const result = await flow.run();
  expect(flow.input(0).options).toEqual(['decide','wait','stop']);
  expect(flow.input(0).verification.primary).toBe(reason);
  expect(flow.model.calls[0].user).not.toContain('private-detail');
  expect(flow.memory.get('discovery_action:one:0')).toMatchObject({primaryCheck:reason});
  expect(result).toMatchObject({outcome:'decide',routes:[],primaryCheck:reason});
  result.outcome = 'decide';
  expect(await flow.run()).toMatchObject({outcome:'decide',routes:[],primaryCheck:reason});
  expect(flow.model.calls).toHaveLength(1);
});

test('首发核实后才开放终审，入口仍须确认同一组织官网，不增加独立材料或重复读取',async () => {
  const markup = (publisher:string) => '<title>Northline training update</title>'+
    '<script type="application/ld+json">'+JSON.stringify({'@type':'Organization',name:'Northline',url:publisher})+'</script>'+
    '<article><time datetime="2026-12-11"></time>'+anchor+' We now have a new delivery deadline each Friday.</article>'+contact;
  const research = pages((url) => url===original.url ? markup(home) : '<title>Northline</title><main>Northline training programmes for distributor teams.</main>');
  const flow = fixture(original,research,[{action:'source'},{action:'identify',organization:'Northline',roleQuote:anchor},
    {action:'visit',ref:'p1'},{action:'decide'}]);
  const dossier = await flow.run();
  expect(flow.input(0).options).toContain('source');
  expect(flow.input(1).options).toContain('identify');
  expect(flow.input(2).options).toContain('visit');
  expect(flow.input(0).options).not.toContain('decide');
  for (const i of [1,2,3]) expect(flow.input(i).options).toContain('decide');
  expect(dossier.routes).toMatchObject([{url:original.url,kind:'form'}]);
  expect(dossier.materials.map((m) => m.url)).toEqual([original.url,home]);
  expect(research.fetchPage).toHaveBeenCalledTimes(2);
  expect((await pages(() => markup('https://publisher.example.org/')).original(original,now)).sourceRoutes).toEqual([]);
});

test('用途来自标题、可选主题和实际表单。商务内容页保留为业务资料',async () => {
  const inspect = (html:string,path='connect') => pages(() => html).inspect(home+path,'Northline',domain,now);
  const topics = '<select name="topic"><option>Customer support</option><option>Technology partnership</option></select>';
  const form = (extra:string) => '<form>'+extra+fields+'</form>';
  expect((await inspect('<title>Technology partnerships</title>'+form(''))).routes).toHaveLength(1);
  expect((await inspect(form(topics))).routes).toHaveLength(1);
  expect((await inspect(form(''),'partnerships')).routes).toEqual([]);
  for (const control of ['<input required name="orderId">','<input required name="project_budget">',
    '<label for="n">Customer ID</label><input id="n" required>','<button formaction="/checkout">Pay</button>',
    'Request a quote','Job application','Unsubscribe','Purchase order','<input required type="password">']) {
    expect((await inspect(form(topics+control))).routes).toEqual([]);
  }
  expect((await inspect('<h1>Technology partnerships</h1><form action="https://else.example.org/sales">'+fields+'</form>')).routes).toEqual([]);
  expect((await inspect('<h1>Business inquiries</h1><form><textarea></textarea><button disabled>Send</button></form>')).routes).toEqual([]);
  const story = '<main><article>'+anchor+' We now have a new delivery deadline each Friday.</article></main>';
  expect((await inspect(story,'business-video')).material.kind).toBe('业务资料');
  expect((await inspect(story+contact,'partners/case-study')).material.kind).toBe('业务资料');
  expect((await inspect(contact)).material.kind).toBe('商务联系页');
});

test('仅可核查已确认官网直接给出的 HTTPS 合作子域，子域须有同名根域回链及实际合作用途', async () => {
  const front = '<title>Northline</title><main>Northline training and studio workflow.</main>'+
    '<a href="'+portal+'">Technology partners</a><a href="https://tools.'+domain+'/contact">Contact us</a>'+
    '<a href="https://partners.'+domain+'.other.org/contact">Partnership</a>';
  const brand = '<title>Northline partnerships</title><header><a href="'+home+'">Northline</a></header>';
  const research = pages((url) => url===home ? front : brand+contact);
  const first = await research.inspect(home,'Northline',domain,now);
  expect(first.links.map(([url]) => url)).toEqual([portal]);
  await expect(research.inspect(portal,'Northline',domain,now)).rejects.toThrow('子域');
  await expect(research.inspect(portal,'Northline','',now)).rejects.toThrow('子域');
  await expect(research.inspect(portal,'Northline',domain,now,'https://other.org/')).rejects.toThrow('子域');
  await expect(research.inspect('https://partners.cdn.pages.dev/contact','Northline','cdn.pages.dev',now,'https://cdn.pages.dev/')).rejects.toThrow('子域');
  expect(research.fetchPage).toHaveBeenCalledTimes(1);
  const verified = await research.inspect(portal,'Northline',domain,now,first.material.url);
  expect(verified).toMatchObject({verified:true,domain,links:[],routes:[{kind:'form',url:portal}],material:{attributedTo:domain,kind:'商务联系页'}});
  const unrelated = await pages(() => '<title>Northline</title>'+contact).inspect(portal,'Northline',domain,now,home);
  expect(unrelated).toMatchObject({verified:false,routes:[]});
  expect(unrelated.material.attributedTo).toBeUndefined();
  const support = await pages(() => brand+'<section>Customer support<form>'+fields+'</form></section>').inspect(portal,'Northline',domain,now,home);
  expect(support.routes).toEqual([]);
});

test('调查过程中沿已确认官网到合作子域，始终保留根域身份，入口核验只约束交付',async () => {
  const article = '<title>Northline workshop update</title><script type="application/ld+json">'+
    JSON.stringify({'@type':'Organization',name:'Northline',url:home})+'</script>'+
    '<article><time datetime="2026-12-11"></time>'+anchor+' We record the weekly intro on Fridays.</article>';
  const homepage = '<title>Northline</title><main>Northline develops distributor training.</main>'+
    '<a href="'+portal+'">Technology partners</a>';
  const research = pages((url) => url===original.url ? article : url===home ? homepage :
    '<title>Northline partnerships</title><header><a href="'+home+'">Northline</a></header>'+contact);
  const flow = fixture(original,research,[{action:'source'},{action:'identify',organization:'Northline',roleQuote:anchor},
    {action:'visit',ref:'p1'},{action:'contact',ref:'p2'},{action:'decide'}]);
  const result = await flow.run();
  expect(flow.input(3).options).toContain('contact');
  expect(flow.input(3).options).toContain('decide');
  expect(flow.input(4).options).toContain('decide');
  expect(result).toMatchObject({domain,outcome:'decide',routes:[{url:portal,kind:'form'}]});
  expect(result.materials[2]).toMatchObject({attributedTo:domain,url:portal});
  expect(research.fetchPage).toHaveBeenCalledTimes(3);
});
