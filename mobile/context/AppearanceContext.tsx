import AsyncStorage from '@react-native-async-storage/async-storage';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useColorScheme, View } from 'react-native';
import { vars } from 'nativewind';

export const appearanceOptions = ['System', 'Light', 'Dark'] as const;
type Appearance = typeof appearanceOptions[number];
const storageKey = 'detail.appearance';

const AppearanceContext = createContext({
  appearance: 'System' as Appearance,
  dark: false,
  setAppearance: (_value: Appearance) => {},
});

export const useAppearance = () => useContext(AppearanceContext);

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [appearance, setPreference] = useState<Appearance>('System');
  const scheme = useColorScheme();
  useEffect(() => {
    let active = true;
    AsyncStorage.getItem(storageKey).then(value => {
      if (active && appearanceOptions.includes(value as Appearance)) setPreference(value as Appearance);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  const dark = appearance === 'Dark' || (appearance === 'System' && scheme === 'dark');
  const setAppearance = (value: Appearance) => {
    setPreference(value);
    void AsyncStorage.setItem(storageKey, value).catch(() => {});
  };
  const palette = dark
    ? { '--detail-canvas': '16 13 32', '--detail-surface': '27 23 48', '--detail-muted': '41 35 66', '--detail-ink': '244 241 255' }
    : { '--detail-canvas': '245 245 247', '--detail-surface': '255 255 255', '--detail-muted': '239 239 242', '--detail-ink': '23 23 27' };
  return <AppearanceContext.Provider value={{ appearance, setAppearance, dark }}>
    <View style={[{ flex: 1 }, vars(palette)]} className="bg-canvas">{children}</View>
  </AppearanceContext.Provider>;
}
