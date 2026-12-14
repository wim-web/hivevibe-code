import { createContext, useContext, useState } from "react";

export const WordWrapDefault = createContext(true);

export function useWordWrap() {
  const preferred = useContext(WordWrapDefault);
  const [override, setOverride] = useState<boolean>();
  return [override ?? preferred, setOverride] as const;
}
