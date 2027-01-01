import type { Metadata } from 'next';
import { pageMetadata } from '../../lib/site';
import View from './view';

/** Public account-deletion page (app-store requirement): indexable, ar/en. */
export const metadata: Metadata = pageMetadata('deleteAccount', '/delete-account');

export default function Page() {
  return <View />;
}
