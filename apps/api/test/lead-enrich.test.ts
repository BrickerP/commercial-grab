import type { Lead } from '@medo-radar/shared';
import {
  LeadEnrichService,
  extractDiscoveredCompanyLinks,
  inEnrichCooldown,
  parseCompanyWebsiteHtml,
  planEnrichSteps,
} from '../src/leads/lead-enrich.service';
import type { GlasserApi } from '../src/collectors/glasser';

const blankLead = (id: string, at: string): Lead => ({
  lead_id: id, kind: 'undetermined', company_lead_id: '', user_type: 'undetermined', name: '', country: '', language: '', org_type: '', track: '', tracks: [], platforms: [], markets: [],
  domain: '', profile_urls: [], wizstar_support: [], policy_risk: [], scene: '', target_role: '', current_tools: [], pain_points: [],
  fit: '待定', intent: '待定', reachability: '待定', queue: 'none', reason: '', contact_permission: '仅观察', business_contacts: [],
  draft: '', draft_zh: '', draft_channel: '', draft_at: null, draft_evidence_ids: [], status: '待评估', invalid_reason: '', invalid_note: '', owner_email: '', claimed_at: null,
  merged_into: '', suppressed: false, locked_fields: [], judged_by: '', prompt_version: '', first_seen: at, last_signal_at: at, judged_at: null, updated_at: at,
});

describe('lead-enrich', () => {
  test('parseCompanyWebsiteHtml keeps business email & partner link, strips free personal emails & phone numbers', () => {
    const html = `<html><head><title>PT Contoh Media</title></head><body>
      Contact us at partner@contohmedia.co.id or boss@gmail.com, phone +62 812-3456-7890.
      <a href="/partnership">Partner with us</a>
      <a href="https://id.linkedin.com/company/contoh-media">LinkedIn</a>
    </body></html>`;
    const parsed = parseCompanyWebsiteHtml(html, 'https://contohmedia.co.id');
    expect(parsed.title).toBe('PT Contoh Media');
    expect(parsed.contacts.map((c) => c.value)).toContain('partner@contohmedia.co.id');
    expect(parsed.contacts.map((c) => c.value)).not.toContain('boss@gmail.com');
    expect(parsed.contacts.some((c) => c.value === 'https://contohmedia.co.id/partnership')).toBe(true);
    expect(parsed.linkedinUrl).toBe('https://www.linkedin.com/company/contoh-media');
  });

  test('inEnrichCooldown enforces 7-day cooldown to prevent enrich → rejudge loops', () => {
    const now = Date.parse('2026-12-10T10:00:00Z');
    expect(inEnrichCooldown([{ action: 'enrich', at: '2026-12-08T10:00:00Z' }], now)).toBe(true);
    expect(inEnrichCooldown([{ action: 'enrich', at: '2026-12-01T10:00:00Z' }], now)).toBe(false);
  });

  test('planEnrichSteps uses exact Monid schema params (company, shop+country, handle, domain)', () => {
    const lead = {
      ...blankLead('ld_1', '2026-12-10 00:00:00'),
      kind: 'company' as const,
      user_type: 'b2b' as const,
      name: 'Contoh Media',
      domain: 'contohmedia.co.id',
      intent: '高' as const,
      profile_urls: [
        'https://www.linkedin.com/company/contoh-media',
        'https://shopee.co.id/contohshop',
        'https://www.tiktok.com/@contohlive',
      ],
    };
    const steps = planEnrichSteps(lead, new Set());
    expect(steps.map((s) => s.step)).toEqual(['website', 'linkedin_company', 'shopee_shop', 'tiktok_live', 'company_base']);
    expect(steps.find((s) => s.step === 'linkedin_company')?.input).toEqual({ company: 'contoh-media' });
    expect(steps.find((s) => s.step === 'shopee_shop')?.input).toEqual({ shop: 'contohshop', country: 'id' });
    expect(steps.find((s) => s.step === 'tiktok_live')?.input).toEqual({ handle: 'contohlive' });
  });

  test('extractDiscoveredCompanyLinks parses LinkedIn company URL (with country subdomain) and skips aggregator domains', () => {
    const found = extractDiscoveredCompanyLinks({
      organic_results: [
        { title: 'ORRO HOME Philippines', link: 'https://ph.linkedin.com/company/orro-home-philippines', displayed_link: '330+ followers', snippet: 'Brand management' },
        { title: 'Crunchbase', link: 'https://www.crunchbase.com/org/orro', displayed_link: 'crunchbase.com', snippet: '...' },
        { title: 'ORRO HOME Official', link: 'https://www.google.com/goto?url=abc', displayed_link: 'https://orrohome.ph › about', snippet: 'Official site' },
      ],
    });
    expect(found.linkedinSlug).toBe('orro-home-philippines');
    expect(found.linkedinUrl).toBe('https://www.linkedin.com/company/orro-home-philippines');
    expect(found.domain).toBe('orrohome.ph');
  });

  test('LeadEnrichService chains company_search → linkedin_company (extracts website) → website + /contact', async () => {
    const lead = {
      ...blankLead('ld_2', '2026-12-10 00:00:00'),
      kind: 'company' as const,
      user_type: 'b2b' as const,
      name: 'ORRO HOME Philippines',
      country: 'PH',
      intent: '高' as const,
    };
    const seenInputs: Record<string, unknown>[] = [];
    const api: GlasserApi = {
      async run(provider, endpoint, input) {
        seenInputs.push({ provider, endpoint, input });
        if (endpoint === '/google/search') {
          return {
            id: 'r1', provider, endpoint, status: 'COMPLETED', http: 200, error: '', charge: 0.00015,
            output: {
              organic_results: [
                { title: 'ORRO HOME Philippines', link: 'https://ph.linkedin.com/company/orro-home-philippines', displayed_link: '330+ followers', snippet: 'Global brand management' },
              ],
            },
          };
        }
        return {
          id: 'r2', provider, endpoint, status: 'COMPLETED', http: 200, error: '', charge: 0.00015,
          output: {
            name: 'ORRO HOME Philippines',
            website: 'https://orrohome.ph/',
            industry: 'Online Retail',
            company_size: '201-500 employees',
            headquarters: 'Taguig, PH',
          },
        };
      },
    };
    const svc = new LeadEnrichService();
    const res = await svc.enrichLead({
      lead,
      existingEvidence: [],
      events: [],
      api,
      fetchHtml: async (url) =>
        url.endsWith('/contact')
          ? '<title>Contact</title><body>Business inquiries: bd@orrohome.ph</body>'
          : '<title>ORRO HOME</title><body>Welcome to ORRO HOME PH</body>',
      now: new Date('2026-12-10T10:00:00Z'),
    });
    expect(res.steps_attempted).toEqual(['company_search', 'linkedin_company', 'website']);
    expect(seenInputs[1].input).toEqual({ queryParams: { company: 'orro-home-philippines' } });
    expect(res.discovered_domain).toBe('orrohome.ph');
    expect(res.discovered_profile_urls).toEqual(['https://www.linkedin.com/company/orro-home-philippines']);
    expect(res.contacts_found.map((c) => c.value)).toContain('bd@orrohome.ph');
    expect(res.contacts_found.map((c) => c.value)).toContain('https://www.linkedin.com/company/orro-home-philippines');
    expect(res.evidence_added.length).toBe(3);
    expect(res.errors).toEqual([]);
  });
});
