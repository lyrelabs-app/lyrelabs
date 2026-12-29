// tests/integration/flows/octave-delegation.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';

import {
    dispatchNumericalCompute,
    NumericalComputeRegistry,
} from '../../../app/src/domains/numerical-model/compute-delegate.js';
import {
    buildOctaveComputeScript,
    createOctaveComputeDelegate,
} from '../../../app/src/recipes/packages/lyrelabs.development-octave/compute-delegate.js';

const signal = new AbortController().signal;

test('NumericalComputeRegistry delegates to Octave binary accelerator in auto/explicit mode and fails closed when unavailable', async () => {
    const localReg = new NumericalComputeRegistry();
    let delegatedCalls = 0;
    const delegate = createOctaveComputeDelegate({
        minWorkSize: 4,
        checkAvailable: async () => true,
        executor: async (script, binaryInputs) => {
            delegatedCalls++;
            assert.match(script, /fread\(fid,Inf,'double'\)/);
            assert.ok(binaryInputs.xs && binaryInputs.ys && binaryInputs.query);
            const expected = Float64Array.from([1.25, 2.25]);
            return { values: new Uint8Array(expected.buffer) };
        },
    });
    localReg.register(delegate);

    const payload = {
        xs: Float64Array.from([0, 1, 2]),
        ys: Float64Array.from([0, 1, 4]),
        query: Float64Array.from([0.5, 1.5]),
    };
    const res = await dispatchNumericalCompute(
        'lagrange-interpolate',
        payload,
        'auto',
        () => ({ values: Float64Array.from([0, 0]) }),
        signal,
        localReg,
    );
    assert.equal(res.backend, 'octave@1');
    assert.equal(delegatedCalls, 1);
    assert.deepEqual(Array.from(res.result.values), [1.25, 2.25]);

    const { script } = buildOctaveComputeScript('fft', { real: Float64Array.from([1, 0, 0, 0]) });
    assert.match(script, /Y = fft\(z\);/);
    assert.match(script, /input_re=fread/);
    assert.doesNotMatch(script, /\b(?:real|imag)=fread/);
    const complex = buildOctaveComputeScript('fft', {
        real: Float64Array.from([1, 0]),
        imag: Float64Array.from([0, 1]),
        inverse: true,
    });
    assert.match(complex.script, /input_im=fread/);
    assert.match(complex.script, /z = input_re \+ 1i \* input_im/);
    assert.match(complex.script, /Y = ifft\(z\)/);
    assert.match(complex.script, /real\(Y\)/);
    assert.match(complex.script, /imag\(Y\)/);

    const offlineReg = new NumericalComputeRegistry();
    offlineReg.register(createOctaveComputeDelegate({ checkAvailable: async () => false }));
    await assert.rejects(
        dispatchNumericalCompute(
            'lagrange-interpolate',
            payload,
            'octave@1',
            () => ({ values: Float64Array.from([0, 0]) }),
            signal,
            offlineReg,
        ),
        /not provisioned or available/,
    );
});
