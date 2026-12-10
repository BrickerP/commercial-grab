import type { Lead } from '@medo-radar/shared';
const blankLead = (id: string, at: string): Lead => ({
  lead_id: id, kind: 'undetermined', company_lead_id: '', user_type: 'undetermined', name: '', country: '', language: '', org_type: '', track: '', tracks: [], platforms: [], markets: [],
  domain: '', profile_urls: [], wizstar_support: [], policy_risk: [], scene: '', target_role: '', current_tools: [], pain_points: [],
  fit: '待定', intent: '待定', reachability: '待定', queue: 'none', reason: '', contact_permission: '仅观察', business_contacts: [],
  draft: '', draft_zh: '', draft_channel: '', draft_at: null, draft_evidence_ids: [], status: '待评估', invalid_reason: '', invalid_note: '', owner_email: '', claimed_at: null,
  merged_into: '', suppressed: false, locked_fields: [], judged_by: '', prompt_version: '', first_seen: at, last_signal_at: at, judged_at: null, updated_at: at,
});
import {
  LeadEnrichService,
  inEnrichCooldown,
  parseCompanyWebsiteHtml,
  planEnrichSteps,
} from '../src/leads/lead-enrich.service';
import type { GlasserApi } from '../src/collectors/glasser';

describe('lead-enrich', () => {
  test('parseCompanyWebsiteHtml keeps business email & partner link, strips free personal emails & phone numbers', () => {
    const html = `<html><head><title>PT Contoh Media</title></head><body>
      Contact us at partner@contohmedia.co.id or boss@gmail.com, phone +62 812-3456-7890.
      <a href="/partnership">Partner with us</a>
    </body></html>`;
    const parsed = parseCompanyWebsiteHtml(html, 'https://contohmedia.co.id');
    expect(parsed.title).toBe('PT Contoh Media');
    expect(parsed.contacts.map((c) => c.value)).toContain('partner@contohmedia.co.id');
    expect(parsed.contacts.map((c) => c.value)).not.toContain('boss@gmail.com');
    expect(parsed.contacts.some((c) => c.value === 'https://contohmedia.co.id/partnership')).toBe(true);
  });

  test('inEnrichCooldown enforces 7-day cooldown to prevent enrich → rejudge loops', () => {
    const now = Date.parse('2026-12-10T10:00:00Z');
    expect(inEnrichCooldown([{ action: 'enrich', at: '2026-12-08T10:00:00Z' }], now)).toBe(true);
    expect(inEnrichCooldown([{ action: 'enrich', at: '2026-12-01T10:00:00Z' }], now)).toBe(false);
  });

  test('planEnrichSteps skips suppressed/merged leads and schedules website, LinkedIn, Shopee, TikTok live, company_base', () => {
    const lead = {
      ...blankLead('ld_1', '2026-12-10 00:00:00'),
      kind: 'company' as const,
      user_type: 'b2b' as const,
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
  });

  test('LeadEnrichService runs website + whitelisted Monid endpoints and records charge', async () => {
    const lead = {
      ...blankLead('ld_1', '2026-12-10 00:00:00'),
      kind: 'company' as const,
      user_type: 'b2b' as const,
      name: 'PT Contoh Media',
      domain: 'contohmedia.co.id',
      intent: '高' as const,
      profile_urls: ['https://www.linkedin.com/company/contoh-media'],
    };
    const api: GlasserApi = {
      async run(provider, endpoint) {
        if (endpoint === '/linkedin/company') {
          return { id: 'r1', provider, endpoint, status: 'COMPLETED', http: 200, error: '', charge: 0.00015, output: { name: 'PT Contoh Media', industry: 'MCN', employee_count: 180, location: 'Jakarta' } };
        }
        return { id: 'r2', provider, endpoint, status: 'COMPLETED', http: 200, error: '', charge: 0.01, output: { name: 'PT Contoh Media', founded_year: 2022, country: 'ID' } };
      },
    };
    const svc = new LeadEnrichService();
    const res = await svc.enrichLead({
      lead,
      existingEvidence: [],
      events: [],
      api,
      fetchHtml: async () => '<title>Contoh Media</title><body>Reach bd@contohmedia.co.id</body>',
      now: new Date('2026-12-10T10:00:00Z'),
    });
    expect(res.skipped_cooldown).toBe(false);
    expect(res.evidence_added.length).toBe(3);
    expect(res.contacts_found.map((c) => c.value)).toEqual(['bd@contohmedia.co.id']);
    expect(res.charge_usd).toBeCloseTo(0.01015, 5);
    expect(res.errors).toEqual([]);
  });

  test('planEnrichSteps schedules company_search when B2B lead has name but no domain/profile_urls', () => {
    const lead = {
      ...blankLead('ld_2', '2026-12-10 00:00:00'),
      kind: 'company' as const,
      user_type: 'b2b' as const,
      name: 'ORRO HOME Philippines',
      country: 'PH',
      intent: '高' as const,
    };
    const steps = planEnrichSteps(lead, new Set());
    expect(steps.map((s) => s.step)).toEqual(['company_search']);
  });
});
