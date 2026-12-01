import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { aboutRule } from '../server/modules/botrules/stale.js';

const RULE = 'Maak nooit taken, controles, advertenties of beslissingskaarten aan over een site die in het Overzicht of het sitedossier als niet meer in beheer staat.';
const MONEY = 'Vraag altijd eerst voordat je geld uitgeeft, een advertentiebudget verhoogt, een betaalde campagne start, iets terugbetaalt of korting geeft';

describe('questions a rule stopped (live 1 Dec 2026)', () => {
  const live = [
    'Jouw regel "geen controles of taken over een site die niet meer in beheer is" hield zojuist mijn controlescript voor RideParts tegen. In de dossiers staat RideParts als "dicht".',
    'PR #81 (taalverwijzingen reifenvorteil.de) is samengevoegd en de uitrol is geslaagd. De controlemeting daarna, alleen lezen op reifenvorteil.de en voordeelbanden.nl, werd geweigerd door je regel over sites die niet meer in beheer zijn.',
    'Jouw regel "geen taken, controles of advertenties over een site die niet meer in beheer is" houdt ook werk tegen voor rideparts.eu (gesloten, niet opgezegd).',
    'De bestellingencontrole van vandaag (30-11) is maar deels gedaan. Je regel "nooit taken, controles, advertenties of kaarten over een site die niet meer in beheer is" blokkeerde ook het alleen lezen van de bestellingen.',
  ];
  it('finds every live question about the repaired rule', () => {
    for (const q of live) assert.equal(aboutRule(q, RULE), true, q);
  });
  it('leaves them alone for another rule', () => {
    for (const q of live) assert.equal(aboutRule(q, MONEY), false, q);
  });
  it('leaves a question an ask rule rightly raised', () => {
    assert.equal(aboutRule('Volgens je regel vraag ik eerst: mag ik het advertentiebudget verhogen naar € 20 per dag?', MONEY), false);
    assert.equal(aboutRule('Mag ik de site rideparts.nl controleren?', RULE), false);
  });
});
