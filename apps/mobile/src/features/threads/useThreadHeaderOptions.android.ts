import { useThreadToolsMenu } from "./ThreadGitControls.shared";
import type { useThreadHeaderOptions as useIosThreadHeaderOptions } from "./useThreadHeaderOptions";

export function useThreadHeaderOptions(
  props: Parameters<typeof useIosThreadHeaderOptions>[0],
): ReturnType<typeof useIosThreadHeaderOptions> {
  const menu = useThreadToolsMenu(props.gitControls);
  return {
    menu,
    options: { contentStyle: { backgroundColor: props.headerColor } },
    sidebar: true,
    fallback: null,
  };
}
