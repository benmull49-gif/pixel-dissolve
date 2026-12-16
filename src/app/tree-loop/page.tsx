import type { Metadata } from 'next';
import TreeLoop from '@/components/tree-loop/TreeLoop';

export const metadata: Metadata = { title: 'PF 2027 · tree loop', description: 'The Pixel Dissolve tree as a looping GIF: snow behind it, blinking lights.' };

export default function TreeLoopPage() {
  return <TreeLoop />;
}
