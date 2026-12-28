/**
 * Text from an agent, a page or a server as one short line, for a dialog the owner decides on. It
 * cannot start a line of its own, hide or reorder characters, close the quotes it is shown in, or
 * stack marks on a letter until they cover the lines around it.
 */
export const oneLine = (text: string, max: number): string => {
  const plain = Array.from(
    text
      // Controls, direction marks and every kind of space, also letters that draw nothing.
      .replace(/[\p{C}\s\u115F\u1160\u2800\u3164\uFFA0]+/gu, " ")
      .replace(/(\p{M}{2})\p{M}+/gu, "$1")
      .replace(/["“”„‟«»＂]/gu, "'")
      .trim(),
  );
  return plain.length > max ? `${plain.slice(0, max).join("")}…` : plain.join("");
};
