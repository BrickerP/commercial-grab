import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { useMemo } from 'react';

marked.setOptions({ gfm: true, breaks: true });

export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text || '') as string, { ADD_ATTR: ['target'] }), [text]);
  return <div className="prose-xm" dangerouslySetInnerHTML={{ __html: html }} />;
}
