// The editor's vanilla-extract styles normally pass through a bundler plugin.
// With a file scope they insert themselves at run time instead.
import { setFileScope } from '@vanilla-extract/css/fileScope';

setFileScope('mounts', 'mounts');
