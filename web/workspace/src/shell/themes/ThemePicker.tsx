import { useContext, useId, useLayoutEffect } from 'react';
import { useI18n } from '../i18n';
import { WorkspaceHeroArtwork, WorkspaceNavIcon } from '../WorkspaceIcons';
import { MotionContext } from './MotionPreference';
import { WorkspaceFormHint } from '../ui/WorkspaceFeedback';
import { WorkspaceToolIcon } from '../ui/WorkspaceControls';
import { WorkspaceSelect } from '../ui/WorkspaceSelect';
import { themes, type WorkspaceTheme } from './catalog';
import { ThemeContext } from './ThemeProvider';

function PaletteIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.6" aria-hidden="true">
      <path d="M12 2a10 10 0 0 0 0 20c2.7 0 3-1.9 2-3.5-1-1.8.1-3.5 2-3.5h2.2C24 15 23.5 2 12 2Z" />
      <g fill="currentColor" stroke="none">
        <circle cx="7" cy="12.5" r="1.5" /><circle cx="10" cy="7.8" r="1.5" /><circle cx="16" cy="8" r="1.5" />
      </g>
    </svg>
  );
}

export function ThemePreview({ theme }: { readonly theme: WorkspaceTheme }) {
  const { select } = useContext(ThemeContext);
  return (
    <ThemeContext.Provider value={{ theme, select }}>
      <span className="oc-theme-preview" data-theme={theme.id} aria-hidden="true">
        <WorkspaceHeroArtwork />
        <span className="oc-theme-sample-icon"><WorkspaceNavIcon icon="write" /></span>
        <span className="oc-theme-swatches"><span /><span /><span /></span>
      </span>
    </ThemeContext.Provider>
  );
}

export function ThemePicker({ value, onChange, disabled }: {
  value: string; onChange: (id: string) => void; disabled: boolean;
}) {
  const { theme, select } = useContext(ThemeContext);
  const { t } = useI18n();
  const { motion, change, unavailable } = useContext(MotionContext);
  const hint = useId();
  useLayoutEffect(() => {
    select(value);
    return () => select('');
  }, [select, value]);
  return (
    <>
      <div className="oc-preference">
        <div>
          <h2 className="oc-section-title">{t('shell.motion')}</h2>
          <WorkspaceFormHint id={hint + '-motion'}>{t('shell.motionHint')}</WorkspaceFormHint>
          {unavailable && <small role="status">{t('shell.motionUnavailable')}</small>}
        </div>
        <WorkspaceSelect leading={<WorkspaceToolIcon name="motion" size={19} />}
          label={t('shell.motion')} describedBy={hint + '-motion'} testId="workspace-motion"
          value={motion} onChange={value => change(value === 'off' ? 'off' : 'system')}
          options={[
            { value: 'system', label: t('shell.motionSystem'), description: t('shell.motionHint') },
            { value: 'off', label: t('shell.motionOff') },
          ]} />
      </div>
      <div className="oc-preference">
        <div>
          <h2 className="oc-section-title">{t('shell.theme')}</h2>
          <WorkspaceFormHint id={hint + '-theme'}>{t('shell.themeHint')}</WorkspaceFormHint>
        </div>
        <WorkspaceSelect leading={<PaletteIcon />} className="oc-theme-picker"
          label={t('shell.theme')} describedBy={hint + '-theme'} testId="workspace-theme"
          value={value} onChange={onChange} disabled={disabled} options={themes.map(option => ({
            value: option.id,
            label: t(option.labelKey),
            description: option.descriptionKey && t(option.descriptionKey),
            leading: <ThemePreview theme={option} />,
          }))} />
      </div>
      <div className="oc-appearance-preview">
        <div>
          <span>{t('shell.themePreview')}</span>
          <strong>{t(theme.labelKey)}</strong>
          {theme.descriptionKey && <span>{t(theme.descriptionKey)}</span>}
        </div>
        <WorkspaceHeroArtwork />
      </div>
    </>
  );
}
