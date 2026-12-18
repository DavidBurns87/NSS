import { useState } from 'react';
import { Phone, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Tabs } from './ui';
import { ProvisioningPanel } from './ProvisioningPanel';
import { PhonesPanel } from './PhonesPanel';

type Section = 'extensions' | 'phones';

/** Admin → Provisioning: the extensions and phones that PhoneManager used to manage. */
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
      ]}
    />
  );
  return section === 'extensions' ? <ProvisioningPanel tabs={tabs} /> : <PhonesPanel tabs={tabs} />;
}

export default Provisioning;
