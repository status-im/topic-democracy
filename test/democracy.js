const assert = require('assert');
const { constants, time } = require('@openzeppelin/test-helpers');

const Democracy = artifacts.require('Democracy');
const MiniMeToken = artifacts.require('MiniMeToken');
const ProposalBase = artifacts.require('ProposalBase');
const ProposalFactory = artifacts.require('ProposalFactory');

const ROOT = constants.ZERO_BYTES32;
const SIMPLE = 2;
const START_DELAY = 3;
const VOTING_DELAY = 7;
const TABULATION_DELAY = 12;

let accounts;
config({
    contracts: {deploy: {
        MiniMeTokenFactory: {},
        MiniMeToken: {args: ['$MiniMeTokenFactory', constants.ZERO_ADDRESS, 0, 'Test', 18, 'TST', true]},
        DelegationBase: {args: [constants.ZERO_ADDRESS]},
        DelegationInit: {},
        DelegationFactory: {args: ['$DelegationBase', '$DelegationInit', constants.ZERO_ADDRESS]},
        ProposalBase: {},
        ProposalInit: {},
        ProposalFactory: {args: ['$ProposalBase', '$ProposalInit', constants.ZERO_ADDRESS]},
        Democracy: {args: [
            '$MiniMeToken', '$DelegationFactory', '$ProposalFactory',
            constants.ZERO_ADDRESS, constants.ZERO_ADDRESS, 0, SIMPLE,
            START_DELAY, VOTING_DELAY, TABULATION_DELAY
        ]}
    }}
}, (_err, web3Accounts) => {
    accounts = web3Accounts;
});

contract('Democracy', function () {
    this.timeout(0);

    async function send(call) {
        return call.send({from: accounts[0], gas: 5000000});
    }

    async function propose(topic, destination, data) {
        const start = await web3.eth.getBlockNumber() + START_DELAY + 1;
        const receipt = await send(Democracy.methods.newProposal(topic, destination, data, start));
        const events = await ProposalFactory.getPastEvents('InstanceCreated', {
            fromBlock: receipt.blockNumber, toBlock: receipt.blockNumber
        });
        const proposals = events.filter(event => event.transactionHash === receipt.transactionHash)
            .map(event => new web3.eth.Contract(ProposalBase._jsonInterface, event.returnValues.instance));
        assert.equal(proposals.length, 2);
        return {start, approval: proposals[0], veto: proposals[1]};
    }

    async function approveAndExecute(topic, destination, data, approveVeto = false) {
        const {start, approval, veto} = await propose(topic, destination, data);
        const approvalEnd = start + VOTING_DELAY;
        const vetoEnd = approvalEnd + START_DELAY;
        await time.advanceBlockTo(start);
        await send(approval.methods.voteDirect(2));
        await time.advanceBlockTo(approvalEnd);
        if (approveVeto) {
            await send(veto.methods.voteDirect(2));
        }
        await send(approval.methods.tabulateDirect(accounts[0]));
        await time.advanceBlockTo(vetoEnd);
        if (approveVeto) {
            await send(veto.methods.tabulateDirect(accounts[0]));
        }
        await time.advanceBlockTo(vetoEnd + TABULATION_DELAY + 1);
        await send(approval.methods.finalize());
        await send(veto.methods.finalize());
        assert.strictEqual(await approval.methods.isApproved().call(), true);
        assert.strictEqual(await veto.methods.isApproved().call(), approveVeto);
        await send(Democracy.methods.executeProposal(approval._address));
    }

    it('passes the configured voting durations to the approval and veto proposals', async function () {
        const {start, approval, veto} = await propose(ROOT, accounts[1], '0x');
        const approvalEnd = start + VOTING_DELAY;
        assert.equal(await approval.methods.blockStart().call(), start);
        assert.equal(await approval.methods.voteBlockEnd().call(), approvalEnd);
        assert.equal(await veto.methods.blockStart().call(), approvalEnd);
        assert.equal(await veto.methods.voteBlockEnd().call(), approvalEnd + START_DELAY);
    });

    it('applies batched topic permissions and executes a permitted child proposal', async function () {
        await send(MiniMeToken.methods.generateTokens(accounts[0], 100));
        const topic = web3.utils.keccak256('payments');
        const token = MiniMeToken._address;
        const democracy = Democracy._address;
        const approveData = MiniMeToken.methods.approve(accounts[1], 42).encodeABI();
        const transferData = MiniMeToken.methods.transfer(accounts[1], 1).encodeABI();
        const approveSig = approveData.slice(0, 10);
        const transferSig = transferData.slice(0, 10);
        const allowed = (dest, data) => Democracy.methods.isTopicAllowed(topic, dest, data).call();

        const addTopic = Democracy.methods.addTopic(
            topic, ProposalFactory._address, ROOT, 0, SIMPLE, START_DELAY, VOTING_DELAY,
            TABULATION_DELAY, [token, accounts[2]], [approveSig, transferSig]
        );
        await approveAndExecute(ROOT, democracy, addTopic.encodeABI());
        assert.strictEqual(await allowed(token, approveData), true);
        assert.strictEqual(await allowed(accounts[2], transferData), true);
        assert.strictEqual(await allowed(token, transferData), false);
        assert.strictEqual(await allowed(accounts[2], approveData), false);
        assert.strictEqual(await allowed(token, '0x'), false);

        await approveAndExecute(topic, token, approveData);
        assert.equal(await MiniMeToken.methods.allowance(democracy, accounts[1]).call(), '42');

        const update = Democracy.methods.changeTopicAllowance(
            topic, [token, constants.ZERO_ADDRESS, accounts[3]],
            [approveSig, transferSig, '0x00000000'], [false, true, true]
        );
        await approveAndExecute(ROOT, democracy, update.encodeABI());
        assert.strictEqual(await allowed(token, approveData), false);
        assert.strictEqual(await allowed(token, transferData), true);
        assert.strictEqual(await allowed(accounts[3], '0x'), true);
        assert.strictEqual(await allowed(accounts[4], '0x'), false);
    });

    it('blocks an approved action when the veto also passes', async function () {
        await send(MiniMeToken.methods.generateTokens(accounts[0], 100));
        const spender = accounts[9];
        const action = MiniMeToken.methods.approve(spender, 42).encodeABI();
        await approveAndExecute(ROOT, MiniMeToken._address, action, true);
        assert.equal(await MiniMeToken.methods.allowance(Democracy._address, spender).call(), '0');
    });
});
