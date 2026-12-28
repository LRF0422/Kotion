import { strict as assert } from 'node:assert'
import {
    KERNEL_HOME_ALIAS_PATH,
    KERNEL_HOME_PATH,
    KERNEL_HOME_PATHS,
    isKernelHomePath,
} from './home-paths'

assert.equal(KERNEL_HOME_PATH, '/home')
assert.equal(KERNEL_HOME_ALIAS_PATH, '/ai')
assert.deepEqual([...KERNEL_HOME_PATHS], ['/home', '/ai'])
assert.equal(isKernelHomePath('/home'), true)
assert.equal(isKernelHomePath('/home/'), true)
assert.equal(isKernelHomePath('/ai'), true)
assert.equal(isKernelHomePath('/ai/'), true)
assert.equal(isKernelHomePath('/'), false)
assert.equal(isKernelHomePath('/home/archive'), false)
assert.equal(isKernelHomePath('/ai/chat'), false)

console.log('AI home route checks passed')
