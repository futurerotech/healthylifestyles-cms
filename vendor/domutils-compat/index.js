// All tree code, including the removeSubsets() fix for GHSA-42h4-gpjh-8xhf, comes from the
// official release. Only the helpers that domutils 4 dropped are added back.

export * from 'domutils-official';
export { isTag, isCDATA, isText, isComment, isDocument, hasChildren } from 'domhandler';

export function findOneChild(test, nodes) {
  return nodes.find(test);
}
