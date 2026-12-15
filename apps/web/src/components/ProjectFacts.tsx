import type { ProjectCitation } from '@medo-radar/shared';
import { fmtDateTime } from '../lib/format';
import { ExtLink } from './wiz';

/** 只呈现仍有效的推荐引文，档案和证据页面不能从这里推进跟进。 */
export function ProjectFacts({ citations, showName = false }: { citations: ProjectCitation[]; showName?: boolean }) {
  return <div className="grid gap-4">
    {citations.map((project,index) => <section key={index} className="min-w-0">
      <h3 className="text-base font-semibold leading-relaxed">
        {showName && project.who && <span className="text-fg-link">{project.who} · </span>}{project.headline}
      </h3>
      {project.facts[0]?.fact !== project.headline && <p className="mt-1 text-sm leading-relaxed text-fg-secondary">{project.facts[0]?.fact}</p>}
      <details className="record-fold mt-1">
        <summary className="text-fg-link">核对原话与出处 · {project.facts.length} 条</summary>
        <ol className="grid gap-3">
          {project.facts.map((f,i) => <li key={i} className="rounded-lg bg-surface-l1 px-3 py-3 text-sm leading-relaxed">
            {i > 0 && <p className="mb-1 font-medium">{f.fact}</p>}
            <blockquote dir="auto" className="whitespace-pre-wrap border-l-2 border-border-l3 pl-3 text-fg-secondary">{f.quote}</blockquote>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <ExtLink href={f.url}>查看原文 ↗</ExtLink>
              <span className="text-fg-secondary">{f.publishedAt ? '发布于 ' : '收录于 '}{fmtDateTime(f.publishedAt || f.fetchedAt)}</span>
            </div>
          </li>)}
        </ol>
      </details>
    </section>)}
  </div>;
}
