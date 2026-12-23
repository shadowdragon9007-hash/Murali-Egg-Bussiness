import React, { useState } from 'react';
import { StyleSheet, View } from 'react-native';
import {
  Card,
  LanguageToggle,
  MonoButton,
  MonoText,
  ScreenContainer,
  TextInputField,
} from '@/components';
import { useApp } from '@/context/AppContext';
import { useI18n } from '@/i18n';
import { createBusinessWorkspace } from '@/services';
import { spacing } from '@/theme';

export function WorkspaceSetupScreen() {
  const { t } = useI18n();
  const { refreshSession, signOut } = useApp();

  const [businessName, setBusinessName] = useState('');
  const [businessNameTa, setBusinessNameTa] = useState('');
  const [ownerName, setOwnerName] = useState('Owner');
  const [deviceName, setDeviceName] = useState('Primary Phone');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleCreate = async () => {
    setErrorMsg(null);
    if (!businessName.trim() || !ownerName.trim() || !deviceName.trim()) {
      setErrorMsg(t.common.required);
      return;
    }

    setLoading(true);
    try {
      await createBusinessWorkspace({
        businessName: businessName.trim(),
        businessNameTa: businessNameTa.trim() || undefined,
        ownerDisplayName: ownerName.trim(),
        deviceName: deviceName.trim(),
      });
      await refreshSession();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create workspace');
    } finally {
      setLoading(false);
    }
  };

  return (
    <ScreenContainer>
      <View style={styles.topRow}>
        <MonoText variant="largeTitle">{t.auth.workspaceSetupTitle}</MonoText>
        <LanguageToggle />
      </View>

      <Card>
        <TextInputField
          label={t.auth.businessNameLabel}
          value={businessName}
          onChangeText={setBusinessName}
          placeholder="Sri Murugan Egg Traders"
        />
        <TextInputField
          label={t.auth.businessNameTaLabel}
          value={businessNameTa}
          onChangeText={setBusinessNameTa}
          placeholder="ஸ்ரீ முருகன் முட்டை வியாபாரம்"
        />
        <TextInputField
          label={t.auth.ownerNameLabel}
          value={ownerName}
          onChangeText={setOwnerName}
        />
        <TextInputField
          label={t.auth.deviceNameLabel}
          value={deviceName}
          onChangeText={setDeviceName}
        />

        {errorMsg ? (
          <MonoText variant="caption" tone="primary">
            {errorMsg}
          </MonoText>
        ) : null}

        <MonoButton
          label={t.auth.createBusinessButton}
          loading={loading}
          onPress={() => void handleCreate()}
        />
        <MonoButton
          label={t.auth.checkInviteButton}
          variant="secondary"
          onPress={() => void refreshSession()}
        />
        <MonoButton
          label={t.auth.signOutThisDevice}
          variant="ghost"
          onPress={() => void signOut()}
        />
      </Card>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  topRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.md,
  },
});
