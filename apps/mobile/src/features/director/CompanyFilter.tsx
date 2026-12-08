import { useAtomValue, useAtomSet } from "@effect/atom-react";
import { DIRECTOR_COMPANIES, type DirectorCompany } from "@t3tools/shared/director2Board";
import { AsyncResult } from "effect/unstable/reactivity";
import { View } from "react-native";
import { AppText } from "../../components/AppText";
import { ActionButton } from "../settings/components/ActionButton";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";

export function useDirectorCompany() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? (preferences.value.directorCompany ?? "All") : "All";
}

export function useSetDirectorCompany() {
  const save = useAtomSet(updateMobilePreferencesAtom);
  return (directorCompany: DirectorCompany) => save({ directorCompany });
}

export function CompanyFilter({
  company,
  companies = DIRECTOR_COMPANIES,
}: {
  company: DirectorCompany;
  companies?: ReadonlyArray<string>;
}) {
  const setCompany = useSetDirectorCompany();
  if (companies.length <= 1) return null;
  return (
    <View className="gap-2">
      <AppText>Company</AppText>
      <View className="flex-row flex-wrap gap-2">
        {companies.map((name) => (
          <ActionButton
            key={name}
            label={name}
            accessibilityLabel={name === company ? `${name}, Selected` : name}
            tone={name === company ? "primary" : "neutral"}
            onPress={() => setCompany(name)}
          />
        ))}
      </View>
    </View>
  );
}
