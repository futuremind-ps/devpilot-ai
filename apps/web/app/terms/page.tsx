import type { Metadata } from 'next';
import { pageMetadata } from '../../lib/site';
import View from './view';

export const metadata: Metadata = pageMetadata('terms', '/terms');

export default function Page() {
  return <View />;
}
