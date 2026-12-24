import React, { useEffect, useState } from 'react';
import { ActivityIndicator, BackHandler, Pressable, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { MonoText } from '@/components';
import { useApp } from '@/context/AppContext';
import { useI18n } from '@/i18n';
import { AuthScreen } from '@/screens/AuthScreen';
import { CustomerDetailScreen } from '@/screens/CustomerDetailScreen';
import { HomeScreen } from '@/screens/HomeScreen';
import { PaymentEntryScreen } from '@/screens/PaymentEntryScreen';
import { PurchaseEntryScreen } from '@/screens/PurchaseEntryScreen';
import { PurchasesTabScreen } from '@/screens/PurchasesTabScreen';
import { ReportsScreen } from '@/screens/ReportsScreen';
import { SaleEntryScreen } from '@/screens/SaleEntryScreen';
import { SalesTabScreen } from '@/screens/SalesTabScreen';
import { StockMoreScreen } from '@/screens/StockMoreScreen';
import { TraderDetailScreen } from '@/screens/TraderDetailScreen';
import { UsernameSetupScreen } from '@/screens/UsernameSetupScreen';
import { WorkspaceSetupScreen } from '@/screens/WorkspaceSetupScreen';
import { SyncProvider } from '@/sync';
import { colors, spacing } from '@/theme';

type MainTab = 'home' | 'sales' | 'purchases' | 'reports' | 'stockMore';

type Route =
  | { readonly kind: 'tab'; readonly tab: MainTab }
  | { readonly kind: 'customerDetail'; readonly customerId: string }
  | { readonly kind: 'traderDetail'; readonly traderId: string }
  | { readonly kind: 'newSale'; readonly preselectedCustomerId?: string }
  | { readonly kind: 'newPurchase'; readonly preselectedTraderId?: string }
  | {
      readonly kind: 'payment';
      readonly mode: 'customer' | 'trader';
      readonly preselectedPartyId?: string;
    };

export function AppNavigator({ disableAutoSync = false }: { readonly disableAutoSync?: boolean }) {
  const { t } = useI18n();
  const { db, loading, authenticated, actor, needsUsernameSetup, handleDeviceRevoked } = useApp();
  const [routeStack, setRouteStack] = useState<Route[]>([{ kind: 'tab', tab: 'home' }]);

  const currentRoute = routeStack[routeStack.length - 1] ?? { kind: 'tab', tab: 'home' };

  const pushRoute = (next: Route) => {
    setRouteStack((prev) => [...prev, next]);
  };

  const popRoute = () => {
    setRouteStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  };

  const switchTab = (tab: MainTab) => {
    setRouteStack([{ kind: 'tab', tab }]);
  };

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (routeStack.length > 1) {
        popRoute();
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [routeStack.length]);

  if (loading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color={colors.ink} />
      </View>
    );
  }

  if (!authenticated) {
    return <AuthScreen />;
  }

  if (!actor) {
    return <WorkspaceSetupScreen />;
  }

  if (needsUsernameSetup) {
    return <UsernameSetupScreen />;
  }

  const activeTab: MainTab = currentRoute.kind === 'tab' ? currentRoute.tab : 'home';

  return (
    <SyncProvider
      businessId={actor.businessId}
      deviceId={actor.deviceId}
      injectedDb={db ?? undefined}
      disableAutoSync={disableAutoSync}
      onDeviceRevoked={() => {
        void handleDeviceRevoked();
      }}
    >
      <View style={styles.root}>
        <View style={styles.screenArea}>
          {currentRoute.kind === 'tab' && currentRoute.tab === 'home' ? (
            <HomeScreen
              onOpenNewSale={() => pushRoute({ kind: 'newSale' })}
              onOpenNewPurchase={() => pushRoute({ kind: 'newPurchase' })}
              onOpenCustomerPayment={() => pushRoute({ kind: 'payment', mode: 'customer' })}
              onOpenTraderPayment={() => pushRoute({ kind: 'payment', mode: 'trader' })}
              onOpenStockAdjustment={() => switchTab('stockMore')}
            />
          ) : null}

          {currentRoute.kind === 'tab' && currentRoute.tab === 'sales' ? (
            <SalesTabScreen
              onSelectCustomer={(customerId) => pushRoute({ kind: 'customerDetail', customerId })}
              onOpenNewSale={(preselectedCustomerId) =>
                pushRoute({ kind: 'newSale', preselectedCustomerId })
              }
            />
          ) : null}

          {currentRoute.kind === 'tab' && currentRoute.tab === 'purchases' ? (
            <PurchasesTabScreen
              onSelectTrader={(traderId) => pushRoute({ kind: 'traderDetail', traderId })}
              onOpenNewPurchase={(preselectedTraderId) =>
                pushRoute({ kind: 'newPurchase', preselectedTraderId })
              }
            />
          ) : null}

          {currentRoute.kind === 'tab' && currentRoute.tab === 'reports' ? <ReportsScreen /> : null}

          {currentRoute.kind === 'tab' && currentRoute.tab === 'stockMore' ? (
            <StockMoreScreen />
          ) : null}

          {currentRoute.kind === 'customerDetail' ? (
            <CustomerDetailScreen
              customerId={currentRoute.customerId}
              onBack={popRoute}
              onOpenNewSale={(customerId) =>
                pushRoute({ kind: 'newSale', preselectedCustomerId: customerId })
              }
              onOpenCustomerPayment={(customerId) =>
                pushRoute({ kind: 'payment', mode: 'customer', preselectedPartyId: customerId })
              }
            />
          ) : null}

          {currentRoute.kind === 'traderDetail' ? (
            <TraderDetailScreen
              traderId={currentRoute.traderId}
              onBack={popRoute}
              onOpenNewPurchase={(traderId) =>
                pushRoute({ kind: 'newPurchase', preselectedTraderId: traderId })
              }
              onOpenTraderPayment={(traderId) =>
                pushRoute({ kind: 'payment', mode: 'trader', preselectedPartyId: traderId })
              }
            />
          ) : null}

          {currentRoute.kind === 'newSale' ? (
            <SaleEntryScreen
              preselectedCustomerId={currentRoute.preselectedCustomerId}
              onDone={popRoute}
              onCancel={popRoute}
            />
          ) : null}

          {currentRoute.kind === 'newPurchase' ? (
            <PurchaseEntryScreen
              preselectedTraderId={currentRoute.preselectedTraderId}
              onDone={popRoute}
              onCancel={popRoute}
            />
          ) : null}

          {currentRoute.kind === 'payment' ? (
            <PaymentEntryScreen
              mode={currentRoute.mode}
              preselectedPartyId={currentRoute.preselectedPartyId}
              onDone={popRoute}
              onCancel={popRoute}
            />
          ) : null}
        </View>

        {currentRoute.kind === 'tab' ? (
          <SafeAreaView edges={['bottom']} style={styles.tabBarSafe}>
            <View style={styles.tabBar}>
              {(
                [
                  ['home', t.tabs.home],
                  ['sales', t.tabs.sales],
                  ['purchases', t.tabs.purchases],
                  ['reports', t.tabs.reports],
                  ['stockMore', t.tabs.stockMore],
                ] as const
              ).map(([tabKey, label]) => {
                const selected = activeTab === tabKey;
                return (
                  <Pressable
                    key={tabKey}
                    testID={`bottom-tab-${tabKey}`}
                    accessibilityRole="tab"
                    accessibilityState={{ selected }}
                    onPress={() => switchTab(tabKey)}
                    style={[styles.tabItem, selected && styles.tabItemActive]}
                  >
                    <MonoText
                      variant="caption"
                      tone={selected ? 'primary' : 'muted'}
                      style={selected ? styles.tabLabelActive : styles.tabLabel}
                    >
                      {label}
                    </MonoText>
                  </Pressable>
                );
              })}
            </View>
          </SafeAreaView>
        ) : null}
      </View>
    </SyncProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.background,
  },
  screenArea: {
    flex: 1,
  },
  loadingContainer: {
    flex: 1,
    backgroundColor: colors.background,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabBarSafe: {
    backgroundColor: colors.background,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  tabBar: {
    flexDirection: 'row',
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  tabItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: spacing.sm,
  },
  tabItemActive: {
    borderTopWidth: 2,
    borderTopColor: colors.ink,
  },
  tabLabel: {
    textAlign: 'center',
  },
  tabLabelActive: {
    textAlign: 'center',
    fontWeight: '700',
  },
});
