import {createInterface} from 'node:readline';
import factory from './frame-profile-sdk.mjs';
const receive=factory.connect(packet=>process.stdout.write(JSON.stringify(packet)+'\n'));
for await(const line of createInterface({input:process.stdin})) receive(JSON.parse(line));
