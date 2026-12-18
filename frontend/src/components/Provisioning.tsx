import { useState } from 'react';
import { Link2, Phone, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Tabs } from './ui';
import { ProvisioningPanel } from './ProvisioningPanel';
import { PhonesPanel } from './PhonesPanel';
import { AssociationsPanel } from './AssociationsPanel';

type Section = 'extensions' | 'phones' | 'associations';

/** Admin → Provisioning: the extensions, phones and phone-to-extension links that PhoneManager used to manage. */
export function Provisioning() {
  const { t } = useTranslation();
  const [section, setSection] = useState<Section>('extensions');
  const tabs = (
    <Tabs
      ariaLabel={t('provisioning.sections', 'Provisioning sections')}
      active={section}
      onChange={(k) => setSection(k as Section)}
      tabs={[
        { key: 'extensions', label: t('provisioning.tab.extensions', 'Extensions'), icon: <Users size={14} /> },
        { key: 'phones', label: t('provisioning.tab.phones', 'Phones'), icon: <Phone size={14} /> },
        { key: 'associations', label: t('provisioning.tab.associations', 'Associations'), icon: <Link2 size={14} /> },
      ]}
    />
  );
  if (section === 'phones') return <PhonesPanel tabs={tabs} />;
  if (section === 'associations') return <AssociationsPanel tabs={tabs} />;
  return <ProvisioningPanel tabs={tabs} />;
}

export default Provisioning;
