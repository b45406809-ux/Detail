import { createContext, useContext, type ReactNode } from 'react';
import { View } from 'react-native';
import { vars } from 'nativewind';

const AppearanceContext = createContext({
  dark: false,
});

export const useAppearance = () => useContext(AppearanceContext);

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const palette = { '--detail-canvas': '245 245 247', '--detail-surface': '255 255 255', '--detail-muted': '239 239 242', '--detail-ink': '23 23 27' };
  return <AppearanceContext.Provider value={{ dark: false }}>
    <View style={[{ flex: 1 }, vars(palette)]} className="bg-canvas">{children}</View>
  </AppearanceContext.Provider>;
}
