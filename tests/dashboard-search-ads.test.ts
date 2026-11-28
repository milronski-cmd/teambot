import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adsAccount, businessRanges, hourRows, last24, siteLabel, siteRow } from '../server/modules/mcp/business.js';

test('a site over the period: clicks, impressions, CTR and weighted position against as many days before', () => {
  const r = businessRanges(7, new Date('2026-11-28T12:00:00Z'));
  assert.equal(r.from, '2026-11-22');
  assert.equal(r.prevFrom, '2026-11-15');
  const rows = [
    { keys: ['2026-11-15'], clicks: 4, impressions: 100, position: 9 },
    { keys: ['2026-11-21'], clicks: 50, impressions: 900, position: 3 }, // the 7th day before: outside a 6-day comparison
    { keys: ['2026-11-22'], clicks: 10, impressions: 200, position: 4 },
    { keys: ['2026-11-27'], clicks: 6, impressions: 300, position: 9 },
    { keys: ['2026-11-28'], clicks: 99, impressions: 999, position: 1 }, // today: after "until"
  ];
  const s = siteRow('sc-domain:warmtepompradar.nl', rows, r, '2026-11-27');
  assert.equal(s.label, 'warmtepompradar.nl');
  assert.equal(s.clicks, 16);
  assert.equal(s.shows, 500);
  assert.equal(s.ctr, 3.2);
  assert.equal(s.position, 7, '(4×200 + 9×300) / 500');
  assert.equal(s.clicksBefore, 4, 'six days before against six days now');
  assert.equal(s.showsBefore, 100);
  const empty = siteRow('https://rideparts.nl/', [], r);
  assert.equal(empty.label, 'rideparts.nl');
  assert.equal(empty.ctr, null);
  assert.equal(empty.position, null);
  assert.equal(siteLabel('https://www.kozijnradar.nl/'), 'www.kozijnradar.nl');
});

test('the last 24 hours: ends with the latest hour Google has, per hour over all sites and per site', () => {
  const h = (iso: string, clicks: number, impressions: number) => ({ keys: [iso], clicks, impressions });
  const a = hourRows([h('2026-11-28T03:00:00-08:00', 2, 40), h('2026-11-27T04:00:00-08:00', 1, 10), h('2026-11-27T03:00:00-08:00', 7, 70), h('niet een uur', 1, 1)]);
  assert.equal(a.length, 3, 'a row without a time is left out');
  const b = hourRows([h('2026-11-28T02:00:00-08:00', 1, 5)]);
  const r = last24([{ site: 'sc-domain:a.nl', rows: a }, { site: 'https://b.nl/', rows: b }], Date.parse('2026-11-28T14:00:00Z'));
  assert.equal(r.state, 'ok');
  assert.equal(r.to, '2026-11-28T12:00:00.000Z', 'the end of the last hour with figures (03:00 PST + 1 h)');
  assert.equal(r.from, '2026-11-27T12:00:00.000Z');
  assert.equal(r.hours.length, 24);
  assert.equal(r.clicks, 4, '2 + 1 + 1; 27 nov 03:00 PST (11:00 UTC) is older than 24 hours');
  assert.equal(r.shows, 55);
  assert.deepEqual(r.sites.map((x) => [x.label, x.clicks]), [['a.nl', 3], ['b.nl', 1]]);
  assert.equal(r.hours[23].clicks, 2, 'the last hour');
  const none = last24([{ site: 'sc-domain:a.nl', rows: [] }]);
  assert.equal(none.from, null);
  assert.match(none.note || '', /nog geen cijfers per uur/);
});

test('Google Ads per account: every campaign, paused ones too, with today, yesterday and the period before', () => {
  const c = (id: string, extra: any) => ({ campaign: { id, ...(extra.campaign || {}) }, ...(extra.metrics ? { metrics: extra.metrics } : {}), ...(extra.campaignBudget ? { campaignBudget: extra.campaignBudget } : {}) });
  const acc = adsAccount(
    { id: '1234567890', name: 'RideParts', currency: 'EUR' },
    {
      list: [
        c('1', { campaign: { name: 'Zoeken onderdelen', status: 'ENABLED', advertisingChannelType: 'SEARCH' }, campaignBudget: { amountMicros: '15000000' } }),
        c('2', { campaign: { name: 'PMax', status: 'PAUSED', advertisingChannelType: 'PERFORMANCE_MAX' }, campaignBudget: { amountMicros: '5000000' } }),
      ],
      period: [c('1', { metrics: { costMicros: '120500000', clicks: '300', impressions: '9000', conversions: 6, conversionsValue: 540.5 } }), c('9', { campaign: { name: 'Oud' }, metrics: { costMicros: '1000000', clicks: '2' } })],
      before: [c('1', { metrics: { costMicros: '100000000', clicks: '250', conversions: 4, conversionsValue: 300 } })],
      today: [c('1', { metrics: { costMicros: '7250000', clicks: '20', conversions: 1 } })],
      yesterday: [c('1', { metrics: { costMicros: '9000000', clicks: '25' } })],
    },
  );
  assert.equal(acc.cost, 121.5);
  assert.equal(acc.costBefore, 100);
  assert.equal(acc.clicks, 302);
  assert.equal(acc.clicksBefore, 250);
  assert.equal(acc.conversions, 6);
  assert.equal(acc.conversionsBefore, 4);
  assert.equal(acc.value, 540.5);
  assert.equal(acc.today, 7.25);
  assert.equal(acc.yesterday, 9);
  assert.equal(acc.todayClicks, 20);
  const names = acc.campaigns.map((x) => `${x.name}:${x.status}`);
  assert.deepEqual(names, ['Zoeken onderdelen:ENABLED', 'Oud:REMOVED', 'PMax:PAUSED'], 'enabled first, a removed one only while it cost money, paused ones stay listed');
  assert.equal(acc.campaigns[0].budget, 15);
  assert.equal(acc.campaigns[0].type, 'SEARCH');
  assert.equal(acc.campaigns.find((x) => x.name === 'PMax')!.cost, 0);
});
