import type { Metadata } from 'next';
import { pageMetadata } from '../../lib/site';
import View from './view';

export const metadata: Metadata = pageMetadata('privacy', '/privacy');

export default function Page() {
  return <View />;
}
