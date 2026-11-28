import { Puzzle, Store } from 'lucide-react';
import type { UIModule } from '../types';
import { MarketPage } from './Market';
import { MySkillsPage } from './MySkills';
import { AgentSkillsSection, AgentTemplateSection, SkillDraftRenderer } from './AgentSkills';
import { PublishersSettings } from './Publishers';
import { DraftInbox, useDraftCount } from './inbox';

/**
 * Skills & marketplace UI:
 *  #/m/skills/            Marktplaats (tabs: bots, skills, apps, bronnen, meldingen as first param)
 *  #/m/skills/mine        Mijn skills (list; /concepten = drafts; /<skillId> = detail)
 */
const mod: UIModule = {
  id: 'skills',
  label: 'Skills & marktplaats',
  pages: [
    { path: '', title: 'Marktplaats', icon: Store, nav: true, component: MarketPage },
    { path: 'mine', title: 'Mijn skills', icon: Puzzle, nav: true, component: MySkillsPage },
  ],
  agentSections: [
    { id: 'skills', title: 'Skills', component: AgentSkillsSection },
    { id: 'template', title: 'Sjabloon en delen', component: AgentTemplateSection },
  ],
  // Members see the policy read-only; owner/admin manage it (enforced server-side).
  settingsTabs: [{ id: 'uitgevers', title: 'Vertrouwde makers', component: PublishersSettings }],
  // skill_draft: the tool's name before 0.4.4 (conversations from then still show their line).
  toolRenderers: { skill_save: SkillDraftRenderer, skill_draft: SkillDraftRenderer },
  // A skill a bot wrote that waits for the owner is in "Wacht op jou" too (inbox.tsx).
  inbox: { useCount: useDraftCount, component: DraftInbox },
};

export default mod;
