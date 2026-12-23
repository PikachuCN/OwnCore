import React, { useEffect, useMemo, useState } from 'react';
import type {
  HostIdentityItemDto,
  MemorySpaceKind,
  MemorySpaceViewDto,
  SharedAudienceMode,
  SpaceWritePolicy,
} from '../../../shell/contracts';
import { buildPrincipalDisplayMap } from '../../../shell/displayLabels';
import { useI18n } from '../../../shell/i18n';
import { memoryApi } from '../memoryApi';

interface CreateSpaceCardProps {
  readonly agentIdentities: readonly HostIdentityItemDto[];
  readonly busy: boolean;
  readonly onBusyChange: (action: string | null) => void;
  readonly onCreated: (space: MemorySpaceViewDto) => Promise<void>;
  readonly onError: (err: unknown) => void;
}

export function CreateSpaceCard({
  agentIdentities,
  busy,
  onBusyChange,
  onCreated,
  onError,
}: CreateSpaceCardProps): React.JSX.Element {
  const { locale, t } = useI18n();
  const principalDisplayMap = useMemo(
    () => buildPrincipalDisplayMap(agentIdentities, locale),
    [agentIdentities, locale],
  );

  const [name, setName] = useState('');
  const [kind, setKind] = useState<MemorySpaceKind>('shared');
  const [audience, setAudience] = useState<SharedAudienceMode>('explicit_grants');
  const [ownerAgentId, setOwnerAgentId] = useState('');
  const [writePolicy, setWritePolicy] = useState<SpaceWritePolicy>('manual_review');
  const [sensitivity, setSensitivity] = useState<'standard' | 'sensitive'>('standard');

  useEffect(() => {
    if (!ownerAgentId && agentIdentities.length > 0) {
      setOwnerAgentId(agentIdentities[0]?.principalId ?? '');
    }
  }, [agentIdentities, ownerAgentId]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!name.trim()) {
      return;
    }
    onBusyChange('create-space');
    try {
      const effectiveAudience: SharedAudienceMode = kind === 'shared' ? audience : 'explicit_grants';
      const lockedManual = kind === 'owner_private' || effectiveAudience === 'all_enabled_members';
      const created = await memoryApi.createSpace({
        spaceKind: kind,
        sharedAudienceMode: effectiveAudience,
        ownerPrincipalId: kind === 'agent_private' ? ownerAgentId : null,
        displayName: name.trim(),
        writePolicy: lockedManual ? 'manual_review' : writePolicy,
        sensitivityLevel: effectiveAudience === 'all_enabled_members' ? 'standard' : sensitivity,
      });
      setName('');
      await onCreated(created);
    } catch (err) {
      onError(err);
    } finally {
      onBusyChange(null);
    }
  }

  return (
    <section className="oc-card" data-testid="create-space-card">
      <h3 className="oc-subsection-title">{t('memory.spaces.createHeading')}</h3>
      <form className="oc-form-full" onSubmit={(e) => void handleSubmit(e)}>
        <label className="oc-field">
          <span className="oc-field-label">{t('memory.spaces.nameLabel')}</span>
          <input
            type="text"
            className="oc-input"
            data-testid="create-space-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('memory.spaces.namePlaceholder')}
            required
            maxLength={120}
          />
        </label>

        <label className="oc-field">
          <span className="oc-field-label">{t('memory.spaces.kindLabel')}</span>
          <select
            className="oc-input"
            data-testid="create-space-kind"
            value={kind}
            onChange={(e) => {
              const nextKind = e.target.value as MemorySpaceKind;
              setKind(nextKind);
              if (nextKind !== 'shared') {
                setAudience('explicit_grants');
              }
              if (nextKind === 'owner_private') {
                setWritePolicy('manual_review');
              }
            }}
          >
            <option value="shared">{t('memory.spaceKind.shared')}</option>
            <option value="owner_private">{t('memory.spaceKind.owner_private')}</option>
            <option value="agent_private">{t('memory.spaceKind.agent_private')}</option>
          </select>
        </label>

        {kind === 'shared' && (
          <label className="oc-field">
            <span className="oc-field-label">{t('memory.spaces.audienceLabel')}</span>
            <select
              className="oc-input"
              value={audience}
              onChange={(e) => {
                const next = e.target.value as SharedAudienceMode;
                setAudience(next);
                if (next === 'all_enabled_members') {
                  setWritePolicy('manual_review');
                  setSensitivity('standard');
                }
              }}
            >
              <option value="explicit_grants">{t('memory.audience.explicit_grants')}</option>
              <option value="all_enabled_members">{t('memory.audience.all_enabled_members')}</option>
            </select>
          </label>
        )}

        {kind === 'agent_private' && (
          <label className="oc-field">
            <span className="oc-field-label">{t('memory.spaces.ownerAgentLabel')}</span>
            <select
              className="oc-input"
              value={ownerAgentId}
              onChange={(e) => setOwnerAgentId(e.target.value)}
              required
            >
              {agentIdentities.map((a) => (
                <option key={a.principalId} value={a.principalId}>
                  {principalDisplayMap.get(a.principalId)?.label ?? a.displayName}
                </option>
              ))}
            </select>
          </label>
        )}

        <div className="oc-form-grid-2">
          <label className="oc-field">
            <span className="oc-field-label">{t('memory.spaces.writePolicyLabel')}</span>
            <select
              className="oc-input"
              disabled={kind === 'owner_private' || audience === 'all_enabled_members'}
              value={kind === 'owner_private' || audience === 'all_enabled_members' ? 'manual_review' : writePolicy}
              onChange={(e) => setWritePolicy(e.target.value as SpaceWritePolicy)}
            >
              <option value="manual_review">{t('memory.writePolicy.manual_review')}</option>
              <option value="auto_accept_new_only">{t('memory.writePolicy.auto_accept_new_only')}</option>
            </select>
          </label>

          <label className="oc-field">
            <span className="oc-field-label">{t('memory.spaces.sensitivityLabel')}</span>
            <select
              className="oc-input"
              disabled={audience === 'all_enabled_members'}
              value={audience === 'all_enabled_members' ? 'standard' : sensitivity}
              onChange={(e) => setSensitivity(e.target.value as 'standard' | 'sensitive')}
            >
              <option value="standard">{t('memory.sensitivity.standard')}</option>
              <option value="sensitive">{t('memory.sensitivity.sensitive')}</option>
            </select>
          </label>
        </div>

        <button
          type="submit"
          className="oc-btn oc-btn-primary"
          data-testid="create-space-submit"
          disabled={busy}
        >
          {busy ? t('memory.spaces.creating') : t('memory.spaces.createBtn')}
        </button>
      </form>
    </section>
  );
}
