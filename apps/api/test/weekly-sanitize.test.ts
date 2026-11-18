import { quoteSupported, sanitizeWeeklyHtml } from '../src/weekly/sanitize';

describe('周报正文清理', () => {
  test('脚本、事件属性、内联样式、外链资源、未知标签都不留；白名单标签与 wk- 类名保留', () => {
    const raw = `<section class="wk-sec evil" style="color:red" onclick="x()"><h2>竞品动作</h2><script>alert(1)</script>
      <p>看 <a href="javascript:alert(1)">坏链接</a> 和 <a href="https://a.com/x?y=1" onclick="z()" class="foo">好链接</a></p>
      <img src="https://t.example/p.png"><iframe src="https://e.com"></iframe><font color="red">红字</font><button>点</button>
      <table class="wk-table"><tr><th colspan="2" style="x">表头</th></tr></table><!-- 注释 --></section>`;
    const out = sanitizeWeeklyHtml(raw);
    expect(out.html).toContain('<section class="wk-sec"><h2>竞品动作</h2>');
    expect(out.html).not.toMatch(/script|onclick|style=|<img|iframe|<font|<button|javascript:|注释|evil/);
    expect(out.html).toContain('红字');                                                                   // 未知标签只去标签、留文字
    expect(out.html).toContain('<a href="https://a.com/x?y=1" target="_blank" rel="noopener noreferrer">好链接</a>');
    expect(out.html).toContain('坏链接');                                                                   // 坏链接留下文字
    expect(out.html).toContain('<th colspan="2">表头</th>');
    expect(out.removed_links).toEqual(['javascript:alert(1)']);
  });

  test('只认输入里出现过的链接：编出来的链接去掉链接、留下文字', () => {
    const out = sanitizeWeeklyHtml('<p><a href="https://real.com/1">真</a><a href="https://fake.com/2">假</a></p>', { allowedUrls: new Set(['https://real.com/1']) });
    expect(out.html).toBe('<p><a href="https://real.com/1" target="_blank" rel="noopener noreferrer">真</a>假</p>');
    expect(out.removed_links).toEqual(['https://fake.com/2']);
  });

  test('引用要能在输入的原话里找到出处，找不到的整块删掉', () => {
    const corpus = ['I keep running out of credits after only a few prompts, this is ridiculous', '改几轮额度就见底，提示词没执行也照扣'];
    expect(quoteSupported('I keep running out of credits after only a few prompts', corpus)).toBe(true);
    expect(quoteSupported('额度就见底，提示词没执行也照扣', corpus)).toBe(true);
    expect(quoteSupported('这是模型自己编的一句话，没有任何出处', corpus)).toBe(false);
    const raw = `<blockquote class="wk-quote"><p>I keep running out of credits after only a few prompts</p><p class="wk-who">— 用户</p></blockquote>
      <blockquote class="wk-quote"><p>这是模型自己编的一句话，没有任何出处</p></blockquote><p>正文</p>`;
    const out = sanitizeWeeklyHtml(raw, { quoteCorpus: corpus });
    expect(out.removed_quotes).toBe(1);
    expect(out.html).toContain('running out of credits');
    expect(out.html).not.toContain('自己编的');
    expect(out.html).toContain('<p>正文</p>');
  });

  test('空输入与超长输入', () => {
    expect(sanitizeWeeklyHtml('').html).toBe('');
    expect(sanitizeWeeklyHtml('<p>' + 'x'.repeat(300_000) + '</p>').html.length).toBeLessThanOrEqual(120_000);
  });
});
