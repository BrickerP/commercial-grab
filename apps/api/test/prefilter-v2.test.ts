import {
  normalizeForPrefilter,
  prefilterRowsV2,
  summarizeMissRates,
  termHitV2,
} from '../src/labeling/prefilter-v2';

describe('prefilter-v2', () => {
  test('Vietnamese diacritic folding matches unaccented posts against accented terms and đ→d', () => {
    expect(normalizeForPrefilter('Tuyển nhân viên bán hàng livestream đồ gia dụng')).toBe(
      'tuyen nhan vien ban hang livestream do gia dung',
    );
    const terms = ['bán hàng livestream', 'nhân viên livestream', 'đồng bộ sản phẩm'];
    expect(termHitV2({ title: 'Can tuyen nhan vien livestream Shopee', text: '', community: '' }, terms)).toBe(true);
    expect(termHitV2({ title: '', text: 'dong bo san pham tu dong', community: '' }, terms)).toBe(true);
    expect(termHitV2({ title: 'hom nay troi dep qua', text: '', community: '' }, terms)).toBe(false);
  });

  test('Thai substring matching keeps Thai tone marks intact', () => {
    const terms = ['ไลฟ์สด', 'นายหน้า'];
    expect(termHitV2({ title: 'หาคนไลฟ์สดขายของ Shopee', text: '', community: '' }, terms)).toBe(true);
  });

  test('word boundary still prevents ASCII false positives', () => {
    expect(termHitV2({ title: 'modify the workflow', text: '', community: '' }, ['dify'])).toBe(false);
    expect(termHitV2({ title: 'trying dify agent', text: '', community: '' }, ['dify'])).toBe(true);
  });

  test('prefilters facebook_group / local_forum and samples dropped rows at configured rate', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({
      platform: i % 2 === 0 ? 'facebook_group' : 'local_forum',
      external_id: `id_${i}`,
      brand_hint: '',
      title: i === 0 ? 'Need AI live host for Shopee' : 'Random off-topic chat',
      text: '',
      community: 'seller-group',
    }));
    // deterministic rng: pick first dropped row for audit sample
    let calls = 0;
    const res = prefilterRowsV2(rows, ['ai live host'], {
      sampleRate: 0.2,
      rng: () => (calls++ === 0 ? 0.05 : 0.9),
    });
    expect(res.keep.map((r) => r.external_id)).toEqual(['id_0']);
    expect(res.auditSampled.map((r) => r.external_id)).toEqual(['id_1']);
    expect(res.dropped.length).toBe(8);
  });

  test('exempts search-based platforms and rows with brand_hint', () => {
    const rows = [
      { platform: 'x', external_id: '1', brand_hint: '', title: 'random', text: '', community: '' },
      { platform: 'facebook_group', external_id: '2', brand_hint: 'heygen', title: 'random', text: '', community: '' },
    ];
    const res = prefilterRowsV2(rows, ['ai avatar'], { sampleRate: 0 });
    expect(res.keep.length).toBe(2);
    expect(res.dropped.length).toBe(0);
  });

  test('summarizeMissRates aggregates by source_id and language sorted by miss rate', () => {
    const out = summarizeMissRates([
      { source_id: 'fb-id', language: 'id', relevant: true },
      { source_id: 'fb-id', language: 'id', relevant: false },
      { source_id: 'kaskus', language: 'id', relevant: false },
      { source_id: 'voz', language: 'vi', relevant: true },
    ]);
    expect(out[0]).toEqual({ source_id: 'voz', language: 'vi', sampled: 1, relevant: 1, miss_rate: 1 });
    expect(out[1]).toEqual({ source_id: 'fb-id', language: 'id', sampled: 2, relevant: 1, miss_rate: 0.5 });
  });
});
