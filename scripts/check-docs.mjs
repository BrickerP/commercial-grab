#!/usr/bin/env node
/**
 * 知识库检查（docs/CLAUDE.md「目录职责」「写事实的规则」）。
 * 文档改得比代码慢：文件搬了、删了，文档里的路径还指着旧地方，下一个读文档的人或 Agent 就会照着不存在的文件去找。
 * 只用 Node 自带模块，iPipe 编译机上也能跑。
 *
 * 查这几样：
 * 1. 入口：根 CLAUDE.md 与 docs/CLAUDE.md 是普通文件，同目录的 AGENTS.md 是指向 CLAUDE.md 的相对软链。
 * 2. 布局：docs/ 第一层只有 CLAUDE.md、AGENTS.md、design/、reference/；design/ 下只有 core/、features/、modules/；
 *    reference/ 与 design 的三个子目录都是扁平的 .md。
 * 3. 格式：每份 design / reference 文档有 Front Matter，含 title、scope，
 *    status 取 draft / active / in_progress / completed。
 * 4. 登记：design/core、design/features、reference 下每份文档与 design/modules/index.md
 *    都在根 CLAUDE.md 的「文档路由」一节里以完整路径出现；其余模块档案在 design/modules/index.md 里出现；
 *    每个 apps/*、packages/*、tools/* 目录在模块索引里以反引号路径出现。
 * 5. 路径：根 CLAUDE.md、README.md、tools/README.md、apps/api/evals/README.md 与 docs/ 下文档里，
 *    反引号中以 apps/ packages/ tools/ deploy/ scripts/ docs/ 开头的路径必须存在，或是 .gitignore 列出的本机文件。
 *    带占位符（< > * { } $ … |）、空格或「:」的不查。
 * 6. 安全：这些文档里不出现 macOS 个人目录（/Users/<名字>）和常见格式的凭据
 *    （rdr_、gl_、sk-、ghp_、AKIA 开头的长串、私钥头）。只认这些格式，别的写法查不出来，靠写的人与审查。
 *
 * 用法：node scripts/check-docs.mjs（在 pnpm lint 里）。
 */
import {existsSync, lstatSync, readFileSync, readdirSync, readlinkSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT = join(fileURLToPath(import.meta.url), '../..');
const STATUSES = ['draft', 'active', 'in_progress', 'completed'];
const MOD_INDEX = 'docs/design/modules/index.md';
const SCANNED = ['CLAUDE.md', 'README.md', 'tools/README.md', 'apps/api/evals/README.md', 'docs/CLAUDE.md'];
const PATH = /`((?:apps|packages|tools|deploy|scripts|docs)\/[^`]*)`/g;
const PLACEHOLDER = /[<>*{}$…|\s:]/;
// 只报类型、不回显匹配到的内容：真凭据的前几位也不该出现在编译日志里。
const SECRET = [
    ['个人绝对路径 /Users/…', /\/Users\/[^/\s`]+/],
    ['形似雷达 API Key 的串', /\brdr_[A-Za-z0-9]{20,}/],
    ['形似 Glasser Key 的串', /\bgl_[A-Za-z0-9]{20,}/],
    ['私钥', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
    ['形似 OpenAI 类密钥的串', /\bsk-[A-Za-z0-9_-]{24,}/],
    ['形似 GitHub 令牌的串', /\bghp_[A-Za-z0-9]{30,}/],
    ['形似 AWS 访问密钥的串', /\bAKIA[0-9A-Z]{16}\b/]
];

const errors = [];

function fail(file, msg) {
    errors.push(`${file}: ${msg}`);
}

function abs(p) {
    return join(ROOT, p);
}

function read(p) {
    return readFileSync(abs(p), 'utf8');
}

function isDir(p) {
    return existsSync(abs(p)) && lstatSync(abs(p)).isDirectory();
}

function list(dir) {
    if (!isDir(dir)) {
        return [];
    }
    return readdirSync(abs(dir)).filter(n => !n.startsWith('.'));
}

// 1. 入口与软链
function checkEntries() {
    for (const dir of ['', 'docs']) {
        const entry = join(dir, 'CLAUDE.md');
        const link = join(dir, 'AGENTS.md');
        if (!existsSync(abs(entry)) || lstatSync(abs(entry)).isSymbolicLink()) {
            fail(entry, '必须是普通文件');
        }
        const linkOk = existsSync(abs(link))
            && lstatSync(abs(link)).isSymbolicLink()
            && readlinkSync(abs(link)) === 'CLAUDE.md';
        if (!linkOk) {
            fail(link, '必须是指向 CLAUDE.md 的相对软链');
        }
    }
}

// 2. 布局，返回需要检查的文档列表
function checkLayout() {
    const allow = (dir, names) => {
        for (const n of list(dir)) {
            if (!names.includes(n)) {
                fail(join(dir, n), `${dir}/ 下不允许出现它`);
            }
        }
    };
    allow('docs', ['CLAUDE.md', 'AGENTS.md', 'design', 'reference']);
    allow('docs/design', ['core', 'features', 'modules']);
    const docs = [];
    for (const dir of ['docs/design/core', 'docs/design/features', 'docs/design/modules', 'docs/reference']) {
        for (const n of list(dir)) {
            const p = `${dir}/${n}`;
            if (isDir(p) || !n.endsWith('.md')) {
                fail(p, '这里只放 .md 文件，不建子目录');
            }
            else {
                docs.push(p);
            }
        }
    }
    return docs;
}

// 3. 格式
function checkFrontMatter(docs) {
    for (const p of docs) {
        const fm = /^---\n([\s\S]*?)\n---\n/.exec(read(p));
        if (!fm) {
            fail(p, '缺 Front Matter');
            continue;
        }
        for (const key of ['title', 'scope', 'status']) {
            if (!new RegExp(`^${key}: \\S`, 'm').test(fm[1])) {
                fail(p, `Front Matter 缺 ${key}`);
            }
        }
        const status = /^status: (\S+)/m.exec(fm[1])?.[1];
        if (status && !STATUSES.includes(status)) {
            fail(p, `status 不合法：${status}`);
        }
    }
}

// 4. 登记
function checkRegistration(docs) {
    const routing = /## 文档路由\n([\s\S]*?)(?=\n## |$)/.exec(read('CLAUDE.md'))?.[1] ?? '';
    if (!routing) {
        fail('CLAUDE.md', '缺「## 文档路由」一节');
    }
    const modIndex = existsSync(abs(MOD_INDEX)) ? read(MOD_INDEX) : '';
    for (const p of docs) {
        const inModules = p.startsWith('docs/design/modules/') && p !== MOD_INDEX;
        const registered = (inModules ? modIndex : routing).includes(`\`${p}\``);
        if (!registered) {
            fail(p, inModules ? `没有在 ${MOD_INDEX} 里登记` : '没有在根 CLAUDE.md 的「文档路由」里登记');
        }
    }
    for (const top of ['apps', 'packages', 'tools']) {
        for (const n of list(top)) {
            if (isDir(`${top}/${n}`) && !modIndex.includes(`\`${top}/${n}\``)) {
                fail(MOD_INDEX, `缺少 \`${top}/${n}\` 的去处`);
            }
        }
    }
}

// 5. 路径与 6. 安全
function checkPathsAndSecrets(docs) {
    const gitignore = existsSync(abs('.gitignore')) ? read('.gitignore') : '';
    const ignored = gitignore.split('\n')
        .map(l => l.trim().replace(/\/$/, ''))
        .filter(l => l && !l.startsWith('#'));
    const isIgnored = p => ignored.some(g => p === g || p.startsWith(`${g}/`) || p.split('/').includes(g));
    const files = [...SCANNED, ...docs].filter(f => existsSync(abs(f)));
    for (const p of files) {
        const text = read(p);
        for (const m of text.matchAll(PATH)) {
            const ref = m[1].replace(/\/$/, '');
            if (!PLACEHOLDER.test(ref) && !existsSync(abs(ref)) && !isIgnored(ref)) {
                fail(p, `引用的路径不存在：${ref}`);
            }
        }
        for (const [kind, re] of SECRET) {
            if (re.test(text)) {
                fail(p, `疑似含有${kind}`);
            }
        }
    }
}

checkEntries();
const docs = checkLayout();
checkFrontMatter(docs);
checkRegistration(docs);
checkPathsAndSecrets(docs);

if (errors.length) {
    console.error(`知识库检查失败（${errors.length} 处），规则见 docs/CLAUDE.md：`);
    for (const e of errors) {
        console.error(`  - ${relative('.', e)}`);
    }
    process.exit(1);
}
console.log(`知识库检查通过：${docs.length} 份文档`);
