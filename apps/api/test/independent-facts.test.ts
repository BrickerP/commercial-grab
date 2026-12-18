import { publicText } from '../src/discovery/paths';
import { corroboration, directLink, includesQuote, jobOnly, proposalSupport, sameOrigin, type Material, type Proposal } from '../src/leads/outreach.rules';

const event: Material = {
  platform:'web',ref:'m1',url:'https://example.org/press/1',title:'Example Studio · Production',
  text:'We open a new production line for translated tutorials next month.',language:'en',author:'',
  publishedAt:'2026-10-10T10:00:00Z',fetchedAt:'2026-10-11T10:00:00Z',sourceId:'search',
  run:'issued',query:'tutorials',kind:'首发资料',origin:'web:one',independentKey:'first',
};
const work: Material = { ...event, platform:'company',ref:'m2',url:'https://example.org/production',
  text:'Our team edits and distributes multiple versions of each training video.',kind:'产品介绍',
  origin:'site:two',independentKey:'second' };

test('同一站点的品牌标题不等于同一正文。只接受可归属的另一项事实',() => {
  expect(sameOrigin(event,work)).toBe(false);
  const prove=(m:Material) => corroboration(event,event.text,m,m.text,'example.org');
  expect(prove(work)).toMatchObject({quote:work.text,anchor:event.text,ref:'m2'});
  expect(prove({...work,text:event.text})).toBeUndefined();
  expect(prove({...work,independentKey:event.independentKey})).toBeUndefined();
  expect(prove({...work,url:event.url+'#more'})).toBeUndefined();
  expect(prove({...work,url:'https://example.org.third-party.org/production'})).toBeUndefined();
  expect(prove({...work,kind:'商务联系页'})).toBeUndefined();
  expect(prove({...work,kind:'招聘'})).toBeUndefined();
  expect(prove({...work,kind:'搜索摘要'})).toBeUndefined();
  expect(prove({...work,platform:'linkedin',url:'https://linkedin.com/posts/abc'})).toBeUndefined();
  const linked = {...work,platform:'linkedin',url:'https://linkedin.com/posts/abc',attributedTo:'example.org'};
  expect(prove(linked)).toMatchObject({origin:work.origin});
  expect(prove({...linked,attributedTo:'unrelated.org'})).toBeUndefined();
  expect(prove({...linked,publishedAt:null})).toBeUndefined();
  expect(prove({...linked,run:''})).toBeUndefined();
  const syndicated={...event,text:event.text.repeat(4)};
  expect(sameOrigin(syndicated,{...work,text:syndicated.text+' Additional link.'})).toBe(true);
});

test('最终复核与调查采用相同引文判据，不按交付状态倒推互证',() => {
  const p: Pick<Proposal,'facts'> = { facts:[
    {ref:'m1',role:'operation',quote:event.text,fact:'业务事件'},
    {ref:'m2',role:'constraint',quote:work.text,fact:'独立的工序'},
  ] };
  expect(proposalSupport(p,[event,work],'example.org')).toMatchObject({ref:'m2',quote:work.text});
  expect(proposalSupport(p,[event,{...work,kind:'目录'}],'example.org')).toBeUndefined();
  expect(proposalSupport(p,[event,work],'other.org')).toBeUndefined();
  expect(proposalSupport(p,[{...event,publishedAt:null},work],'example.org')).toBeUndefined();
  expect(proposalSupport({...p,facts:p.facts.map((f) => ({...f,role:'identity'}))},[event,work],'example.org')).toBeUndefined();
});

test('公开采购标题中的 Hiring 可以继续核实提案入口，普通招聘不能借用这一例外',() => {
  const post={...event,title:'Hiring an editor',kind:'采购',url:'https://www.upwork.com/jobs/~123'};
  expect(jobOnly(post)).toBe(false);
  expect(directLink(post)).toBe('project');
  for (const bad of [{...post,kind:'招聘'},{...post,platform:'jobs'},{...post,url:'https://upwork.com.bad.org/jobs/~123'},
    {...post,url:'https://www.upwork.com/account'}]) {
    expect(jobOnly(bad)).toBe(true);
    expect(directLink(bad)).toBeUndefined();
  }
});

test('引文按模型读到的公开文本核对：隐去的联系方式、网址、Markdown 记号和表情不造成失配，原文没有的话仍失配',() => {
  const post: Material = { ...event, title:'Weekly videos',
    text:'Need a **partner** for [weekly product videos](https://example.org/brief) 🎬 — email ops@example.org or call +1 415 555 0100. Budget is fixed per month.' };
  // 模型读到的是 publicText 处理后的正文，照抄它必须对得上
  expect(includesQuote(post,publicText(post.text))).toBe(true);
  for (const quote of ['Need a partner for weekly product videos','Need a partner for [weekly product videos](',
    'email [邮箱已隐去] or call [电话已隐去].','email ops@example.org or call','Budget is fixed per month!']) {
    expect(includesQuote(post,quote)).toBe(true);
  }
  for (const quote of ['Need a partner for daily product videos','https://example.org/brief','🎬 🎬 🎬 🎬','call me']) {
    expect(includesQuote(post,quote)).toBe(false);
  }
});
