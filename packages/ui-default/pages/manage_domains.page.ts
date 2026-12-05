import { bindDomainSettingsEditor } from '../components/domain_settings_editor';
import { NamedPage } from '../misc/Page';

export default new NamedPage('manage_domains', () => {
  const root = document.querySelector<HTMLElement>('[data-domain-settings-editor]');
  if (root) bindDomainSettingsEditor(root);
});
