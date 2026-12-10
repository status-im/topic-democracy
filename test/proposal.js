const {
    BN,
    time,
    constants,
    expectEvent, 
    expectRevert,
  } = require('@openzeppelin/test-helpers');
const { MerkleTree } = require('../utils/merkleTree.js');
const { voteTypedData, voteLeafData } = require('../utils/signedVote.js');

let signingRequestId = 0;
function signBallot(signer, typedData) {
    return new Promise((resolve, reject) => {
        const request = {
            jsonrpc: '2.0',
            id: 'ballot-' + ++signingRequestId,
            method: 'eth_signTypedData',
            params: [signer, typedData]
        };
        web3.currentProvider.send(request, (error, response) => {
            if (error || response.error) reject(error || new Error(response.error.message));
            else resolve(response.result);
        });
    });
}

async function publishBallots(proposal, vote, signers) {
    const chainId = await proposal.methods.votingChainId().call();
    const typedData = voteTypedData(chainId, proposal.options.address, vote);
    const digest = await proposal.methods.getVoteHash(vote).call();
    const signatures = await Promise.all(signers.map(signer => signBallot(signer, typedData)));
    const leaves = signatures.map((sig, i) => voteLeafData(digest, signers[i], sig));
    const tree = new MerkleTree(leaves);
    const root = tree.getHexRoot();
    const receipt = await proposal.methods.voteSigned(root).send({from: accounts[0]});
    const position = receipt.events.VoteSignatures.returnValues.position;
    expectEvent(receipt, 'VoteSignatures', {position, merkleTree: root});
    return signatures.map((signature, i) => ({
        vote, signature, signer: signers[i], position, proof: tree.getHexProof(leaves[i])
    }));
}

const DelegationFactory = artifacts.require('DelegationFactory');
const MiniMeToken = artifacts.require('MiniMeToken');
const Delegation = artifacts.require('Delegation');
const ProposalFactory = artifacts.require('ProposalFactory');
const ProposalBase = artifacts.require('ProposalBase');

var pTest;

config({
    contracts: {deploy:{
        "MiniMeTokenFactory": {
        },
        "MiniMeToken": {
            "args": [
                "$MiniMeTokenFactory",
                constants.ZERO_ADDRESS,
                0,
                "TestMiniMeToken",
                18,
                "TST",
                true
            ]
        },
        "DelegationBase": {
            "args": [ constants.ZERO_ADDRESS ]
        },
        "DelegationInit": {},
        "DelegationFactory": {
            "args": ["$DelegationBase", "$DelegationInit", constants.ZERO_ADDRESS]
        },
        "ProposalBase": {},
        "ProposalInit": {},
        "ProposalFactory": {
            "args": ["$ProposalBase", "$ProposalInit", constants.ZERO_ADDRESS]
        }

      }}
  }, (_err, web3_accounts) => {
    accounts = web3_accounts;
    defaultDelegate = accounts[5];
    pTest = new ProposalTest(web3_accounts,  web3_accounts[5], '1000000')
  });

class ProposalTest{

    constructor(accounts, defaultDelegate, initialBalance){
        this.accounts = accounts;
        this.defaultDelegate = defaultDelegate;
        this.initialBalance = initialBalance;
    }

    async init(){
        await this.mintTokens();
        this.RootDelegation = await this.newDelegation(constants.ZERO_ADDRESS, this.defaultDelegate);
        this.ChildDelegation = await this.newDelegation(this.RootDelegation._address, this.defaultDelegate);
        await this.RootDelegation.methods.delegate(this.accounts[1]).send({from: this.accounts[0]});
        await this.RootDelegation.methods.delegate(this.accounts[2]).send({from: this.accounts[1]});
        await this.RootDelegation.methods.delegate(this.accounts[3]).send({from: this.accounts[2]});
        // root: 4 -> 4
        await this.RootDelegation.methods.delegate(this.accounts[4]).send({from: this.accounts[4]});
    
        // root: 6 -> 7 -> 8 -> 9 -> 6 (circular)
        await this.RootDelegation.methods.delegate(this.accounts[7]).send({from: this.accounts[6]});
        await this.RootDelegation.methods.delegate(this.accounts[8]).send({from: this.accounts[7]});
        await this.RootDelegation.methods.delegate(this.accounts[9]).send({from: this.accounts[8]});
        await this.RootDelegation.methods.delegate(this.accounts[6]).send({from: this.accounts[9]});
        // child: 5 -> 6
        await this.ChildDelegation.methods.delegate(this.accounts[6]).send({from: this.accounts[5]})
      }
    
      async delegationOf(contract, influenceSrc) {
        let delegation = [];
        var curDelegate = influenceSrc;
        do {
            delegation.push(curDelegate)
            curDelegate = await contract.methods.delegatedTo(curDelegate).call();
        }while(!delegation.includes(curDelegate));
        return delegation;
    }
    
    mintTokens() {
        return Promise.all(
            this.accounts.map((account) => {
                return MiniMeToken.methods.generateTokens(account, this.initialBalance).send({from: this.accounts[0]});
            })
        );
    }
    
    async newDelegation(topDelegation, defaultDelegate) {
        const receipt = await DelegationFactory.methods.createDelegation(topDelegation, defaultDelegate, defaultDelegate).send({from: accounts[0]});
        return new web3.eth.Contract(Delegation._jsonInterface,receipt.events.InstanceCreated.returnValues.instance);
    }
    
    async newProposal(MiniMeToken, Delegation, dataHash, tabulationBlockDelay, blockStart, blockEndDelay, quorumType) {
        const receipt = await ProposalFactory.methods.createProposal(
            MiniMeToken._address, 
            Delegation._address, 
            dataHash, 
            tabulationBlockDelay, 
            blockStart, 
            blockEndDelay, 
            quorumType
        ).send({from: accounts[0]}) 
        return new web3.eth.Contract(ProposalBase._jsonInterface, receipt.events.InstanceCreated.returnValues.instance);
    }
    
    async addGas(call, from, amount=21000) {
        return call.send({
            gas: await call.estimateGas({gas: 8000000})+amount,
            from: from
        });
    }
    
    async tabulateDirect(proposal, account) {
        return this.addGas(proposal.methods.tabulateDirect(account), web3.eth.defaultAccount);
    }
    
    async tabulateDelegated(proposal, account) {
        let nc = proposal.methods.tabulateDelegated(account, false);
        let yc = proposal.methods.tabulateDelegated(account, true);
        let ng = await nc.estimateGas();
        let yg = await yc.estimateGas();
        var call = nc;
        if(yg < ng && await proposal.methods.delegateOf(account).call() == await proposal.methods.cachedDelegateOf(account).call()){
            call = yc;
        }
        return this.addGas(call, web3.eth.defaultAccount);
    }
    
    async tabulateSigned(proposal, sig) {
        return this.addGas(
            proposal.methods.tabulateSigned(
                sig.vote,
                sig.position,
                sig.proof,
                sig.signature
            ),
            web3.eth.defaultAccount
        );
    }
    
}
  

contract("Proposal", function() {
    this.timeout(0);

    const QUORUM_QUALIFIED = '0';
    const QUORUM_MAJORITY = '1';
    const QUORUM_SIMPLE = '2';

    const VOTE_NULL = 0;
    const VOTE_REJECT = '1';
    const VOTE_APPROVE = '2';
    const blockEndDelay = '10';
    const tabulationBlockDelay = 40;

    describe("detailed test", function () {  
                
        var sigs = [];
        var testProposal;
        var blockStart;
        var voteBlockEnd;
        it("inits test", async function () {
            await pTest.init() 
        });
        
        it("create proposal by factory", async function () {
            blockStart = +await web3.eth.getBlockNumber() + 10;
            testProposal = await pTest.newProposal(
                MiniMeToken,  
                pTest.RootDelegation, 
                "0xDA0", 
                tabulationBlockDelay, 
                blockStart, 
                blockEndDelay, 
                QUORUM_QUALIFIED
            );
        });
        
        it("rejects signed votes while not voting period ", async function () { 
            assert(await web3.eth.getBlockNumber() < blockStart, "Wrong block number")
            await expectRevert(
                testProposal.methods.voteSigned(constants.ZERO_BYTES32).send({from: accounts[0]}),
                "Voting not started"
            )
        });

        it("rejects direct votes while not voting period ", async function () { 
            assert(await web3.eth.getBlockNumber() < blockStart, "Wrong block number")
            await expectRevert(
                testProposal.methods.voteDirect(VOTE_APPROVE).send({from: accounts[0]}),
                "Voting not started"
            )
        });


        it("increases block number to vote block start", async function () {
            await time.advanceBlockTo(blockStart);
            assert(await web3.eth.getBlockNumber() >= blockStart, "Wrong block number")
        }); 


        it("direct vote", async function () { 
            let receipt = await testProposal.methods.voteDirect(VOTE_REJECT).send({from: accounts[5]});
            expectEvent(receipt, 'Voted', {
                vote: VOTE_REJECT,
                voter: accounts[5]
            });
        });   

  

        it("signed vote at voting period", async function () {
            sigs = await publishBallots(testProposal, VOTE_APPROVE, accounts);
        });

        it("tests under block end", async function () {
            voteBlockEnd = +await testProposal.methods.voteBlockEnd().call();
            assert(await web3.eth.getBlockNumber() <= voteBlockEnd, "Current block number is too low for testing");
        })

        it("reject tabulateDirect when voting not ended", async function () {
            await expectRevert(
                testProposal.methods.tabulateDirect(accounts[5]).send({from: accounts[0]}),
                "Voting not ended"
            )
        }); 

        it("reject tabulateDelegated when voting not ended", async function () {
            await expectRevert(
                testProposal.methods.tabulateDelegated(accounts[0], false).send({from: accounts[0]}),
                "Voting not ended"
            )
        }); 

        it("reject tabulateSigned when voting not ended", async function () {
            sig = sigs[0];
            await expectRevert(
                testProposal.methods.tabulateSigned(sig.vote, sig.position, sig.proof, sig.signature).send({from: accounts[0]}),
                "Voting not ended"
            )
        }); 
        
        it("increases block number to vote block end", async function () {
            await time.advanceBlockTo(+voteBlockEnd+1);
            assert(await web3.eth.getBlockNumber() > voteBlockEnd, "Wrong block number")
        }); 

        it("rejects direct votes when voting period ended", async function () { 
            await expectRevert(
                testProposal.methods.voteDirect(VOTE_APPROVE).send({from: accounts[0]}),
                "Voting ended"
            )
        });

        it("rejects signed votes when voting period ended", async function () { 
            await expectRevert(
                testProposal.methods.voteSigned(constants.ZERO_BYTES32).send({from: accounts[0]}),
                "Voting ended"
            )
        });

        it("reports a self-delegation with no vote", async function () {
            await expectRevert(
                testProposal.methods.delegateOf(accounts[4]).call(),
                "No delegate voted"
            );
            await expectRevert(
                testProposal.methods.tabulateDelegated(accounts[4], false).call(),
                "No delegate voted"
            );
        });

        it("should not have a lastTabulationBlock", async function () {
            assert.equal(await testProposal.methods.lastTabulationBlock().call(), '0'); 
        })

        it("keeps an empty tabulation open until its deadline", async function () {
            await expectRevert(
                testProposal.methods.finalize().send({from: accounts[0]}),
                "Tabulation not ended"
            )
        });  

        it("tabulates reject influence from default delegate", async function () { 
            receipt = await pTest.tabulateDelegated(testProposal, accounts[3]);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Claimed", {
                vote: VOTE_REJECT,
                claimer: accounts[5],
                source: accounts[3]
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_REJECT,
                total: ''+pTest.initialBalance * 1
            })
        }); 

        it("tabulates reject influence from self voter", async function () {
            let receipt = await pTest.tabulateDirect(testProposal, accounts[5]);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Claimed", {
                vote: VOTE_REJECT,
                claimer: accounts[5],
                source: accounts[5]
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_REJECT,
                total: ''+pTest.initialBalance * 2
            })
        });   

        it("tabulates approve influence from voteSigned ", async function () { 
            let sig = sigs[2];
            let receipt = await pTest.tabulateSigned(testProposal, sig);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Voted", {
                vote: sig.vote,
                voter: sig.signer,
            });
            expectEvent(receipt, "Claimed", {
                vote: sig.vote,
                claimer: sig.signer,
                source: sig.signer
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_APPROVE,
                total: ''+pTest.initialBalance * 1
            })
        });  


        it("should not tabulate for delegate if voted ", async function () { 
            await expectRevert(
                testProposal.methods.tabulateDelegated(accounts[2], false).send({from: accounts[0]}),
                "Source already voted"
            )
            await expectRevert(
                testProposal.methods.tabulateDelegated(accounts[5], false).send({from: accounts[0]}),
                "Source already voted"
            )
        });  

        it("tabulates approve influence from direct delegate", async function () { 
            let receipt = await pTest.tabulateDelegated(testProposal, accounts[1]);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Claimed", {
                vote: VOTE_APPROVE,
                claimer: accounts[2],
                source: accounts[1]
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_APPROVE,
                total: ''+pTest.initialBalance * 2
            })
        });  

        it("tabulates approve influence from indirect delegate", async function () { 
            let receipt = await pTest.tabulateDelegated(testProposal, accounts[0]);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Claimed", {
                vote: VOTE_APPROVE,
                claimer: accounts[2],
                source: accounts[0]
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_APPROVE,
                total: ''+pTest.initialBalance * 3
            })
        });    

        it("reports a circular delegation with no vote for both lookup modes", async function () {
            await expectRevert(
                testProposal.methods.cachedDelegateOf(accounts[7]).call(),
                "No delegate voted"
            );
            for (const cached of [false, true]) {
                await expectRevert(
                    testProposal.methods.tabulateDelegated(accounts[7], cached).call(),
                    "No delegate voted"
                );
                await expectRevert(
                    testProposal.methods.precomputeDelegation(accounts[7], !cached).call(),
                    "No delegate voted"
                );
            }
        });


        it("tabulates approve signature from circular delegation", async function () { 
            receipt = await pTest.tabulateSigned(testProposal, sigs[7]);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_APPROVE,
                total: ''+pTest.initialBalance * 4
            })
        })

        it("tabulates approve influence from circular direct delegate", async function () { 
            var receipt = await pTest.tabulateDelegated(testProposal, accounts[6]);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Claimed", {
                vote: VOTE_APPROVE,
                claimer: accounts[7],
                source: accounts[6]
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_APPROVE,
                total: ''+pTest.initialBalance * 5
            })
        })
        
        it("tabulates approve influence from circular indirect delegate", async function () { 
            receipt = await pTest.tabulateDelegated(testProposal, accounts[9]);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Claimed", {
                vote: VOTE_APPROVE,
                claimer: accounts[7],
                source: accounts[9]
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_APPROVE,
                total: ''+pTest.initialBalance * 6
            })
        })
        it("tabulates approve influence from circular delegate of claiming delegate", async function () { 
            receipt = await pTest.tabulateDelegated(testProposal, accounts[8]);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Claimed", {
                vote: VOTE_APPROVE,
                claimer: accounts[7],
                source: accounts[8]
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_APPROVE,
                total: ''+pTest.initialBalance * 7
            })
        })

        it("retabulates approve influence to self vote from delegate claimed reject", async function () {
            sig = sigs[3];
            receipt = await pTest.tabulateSigned(testProposal, sig);
            assert.equal(await web3.eth.getBlockNumber()+'', await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Voted", {
                vote: sig.vote,
                voter: sig.signer,
            });
            expectEvent(receipt, "Claimed", {
                vote: sig.vote,
                claimer: sig.signer,
                source: sig.signer
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_REJECT,
                total: ''+pTest.initialBalance * 1
            })
            expectEvent(receipt, "PartialResult", {
                vote: VOTE_APPROVE,
                total: ''+pTest.initialBalance * 8
            })
        });  

        it("retabulates approve influence to self vote", async function () {
            await pTest.addGas(testProposal.methods.precomputeDelegation(accounts[8], true), accounts[0]);
            assert.equal(await testProposal.methods.cachedDelegateOf(accounts[8]).call(), accounts[7]);
            sig = sigs[6];
            let lastTabulationBlock = await testProposal.methods.lastTabulationBlock().call();
            receipt = await pTest.tabulateSigned(testProposal, sig);
            assert.equal(lastTabulationBlock, await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Voted", {
                vote: sig.vote,
                voter: sig.signer,
            });
            expectEvent(receipt, "Claimed", {
                vote: sig.vote,
                claimer: sig.signer,
                source: sig.signer
            })
        });  
        
        it("retabulates approve influence to indirect delegate", async function () { 
            let lastTabulationBlock = await testProposal.methods.lastTabulationBlock().call();
            assert.equal(await testProposal.methods.cachedDelegateOf(accounts[8]).call(), accounts[6]);
            receipt = await pTest.addGas(testProposal.methods.tabulateDelegated(accounts[8], true), accounts[0]);
            assert.equal(lastTabulationBlock, await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Claimed", {
                vote: VOTE_APPROVE,
                claimer: accounts[6],
                source: accounts[8]
            })
        });    

        it("retabulates approve influence to direct delegate", async function () {
            let lastTabulationBlock = await testProposal.methods.lastTabulationBlock().call();
            receipt = await pTest.tabulateDelegated(testProposal, accounts[9]);
            assert.equal(lastTabulationBlock, await testProposal.methods.lastTabulationBlock().call());
            expectEvent(receipt, "Claimed", {
                vote: VOTE_APPROVE,
                claimer: accounts[6],
                //source: accounts[?]
            })
        });    
        
        it("rejects finalization before tabulation end", async function () { 
            assert(await web3.eth.getBlockNumber() < +voteBlockEnd + tabulationBlockDelay, "Wrong block number")
            await expectRevert(
                testProposal.methods.finalize().send({from: accounts[0]}),
                "Tabulation not ended"
            )
        }); 

        it("rejects clear before finalization", async function () { 
            await expectRevert(
                testProposal.methods.clear().send({from: accounts[0]}),
                "Not finalized"
            )
        }); 

        it("advances past the fixed tabulation deadline", async function () {
            await time.advanceBlockTo(+voteBlockEnd + tabulationBlockDelay + 1);
        });

        it("finalizes after tabulation end", async function (){
            receipt = await testProposal.methods.finalize().send({from: web3.eth.defaultAccount});
            expectEvent(receipt, "FinalResult", {result: VOTE_APPROVE});
        });


        it("reject tabulateDirect after finalization", async function () {
            await expectRevert(
                testProposal.methods.tabulateDirect(accounts[5]).send({from: accounts[0]}),
                "Tabulation ended"
            )
        }); 

        it("reject tabulateDelegated after finalization", async function () {
            await expectRevert(
                testProposal.methods.tabulateDelegated(accounts[0], false).send({from: accounts[0]}),
                "Tabulation ended"
            )
        }); 

        it("reject tabulateSigned after finalization", async function () {
            sig = sigs[0];
            await expectRevert(
                testProposal.methods.tabulateSigned(sig.vote, sig.position, sig.proof, sig.signature).send({from: accounts[0]}),
                "Tabulation ended"
            )
        }); 

        it("rejects finalization after finalization", async function () { 
            await expectRevert(
                testProposal.methods.finalize().send({from: accounts[0]}),
                "Already finalized"
            )
        }); 

        it("clear after finalization", async function () { 
            await testProposal.methods.clear().send({from: web3.eth.defaultAccount});
        }); 
    });

    describe("delegation resolution", function () {
        it("reports empty defaults and chains leading into a cycle without a vote", async function () {
            const delegation = await pTest.newDelegation(constants.ZERO_ADDRESS, constants.ZERO_ADDRESS);
            await delegation.methods.delegate(accounts[1]).send({from: accounts[0]});
            await delegation.methods.delegate(accounts[2]).send({from: accounts[1]});
            await delegation.methods.delegate(accounts[1]).send({from: accounts[2]});
            const proposal = await pTest.newProposal(
                MiniMeToken, delegation, constants.ZERO_BYTES32, tabulationBlockDelay,
                await web3.eth.getBlockNumber(), blockEndDelay, QUORUM_SIMPLE
            );
            await time.advanceBlockTo(+await proposal.methods.voteBlockEnd().call() + 1);
            for (const source of [accounts[0], accounts[4]]) {
                await expectRevert(proposal.methods.delegateOf(source).call(), "No delegate voted");
                await expectRevert(proposal.methods.cachedDelegateOf(source).call(), "No delegate voted");
            }
        });

        it("reserves a direct voter's balance for its own vote before tabulation", async function () {
            const proposal = await pTest.newProposal(
                MiniMeToken, pTest.RootDelegation, constants.ZERO_BYTES32, tabulationBlockDelay,
                await web3.eth.getBlockNumber(), blockEndDelay, QUORUM_SIMPLE
            );
            await proposal.methods.voteDirect(VOTE_APPROVE).send({from: accounts[6]});
            await proposal.methods.voteDirect(VOTE_REJECT).send({from: accounts[7]});
            await time.advanceBlockTo(+await proposal.methods.voteBlockEnd().call() + 1);
            for (const cached of [false, true]) {
                await expectRevert(proposal.methods.tabulateDelegated(accounts[6], cached).call(), "Source already voted");
            }
            assert.equal(await proposal.methods.tabulated(accounts[6]).call(), constants.ZERO_ADDRESS);
            const receipt = await pTest.tabulateDirect(proposal, accounts[6]);
            expectEvent(receipt, "Claimed", {vote: VOTE_APPROVE, claimer: accounts[6], source: accounts[6]});
        });
    });

    describe("fixed tabulation deadline", function () {
        it("counts a ballot in the last block and can finalize in the next block", async function () {
            const start = await web3.eth.getBlockNumber();
            const proposal = await pTest.newProposal(MiniMeToken, pTest.ChildDelegation,
                constants.ZERO_BYTES32, 2, start, 5, QUORUM_SIMPLE);
            const deadline = +await proposal.methods.tabulationBlockEnd().call();
            assert.equal(deadline, start + 5 + 2);
            await proposal.methods.voteDirect(VOTE_APPROVE).send({from: accounts[0]});
            await time.advanceBlockTo(deadline - 1);
            const receipt = await proposal.methods.tabulateDirect(accounts[0]).send({from: accounts[0], gas: 500000});
            assert.equal(receipt.blockNumber, deadline);
            await expectRevert(proposal.methods.finalize().call(), "Tabulation not ended");
            await time.advanceBlock();
            await expectRevert(proposal.methods.tabulateDirect(accounts[0]).call(), "Tabulation ended");
            await proposal.methods.finalize().send({from: accounts[0]});
            assert.equal(await proposal.methods.isApproved().call(), true);
        });

        it("allows one tabulation block for zero delay and rejects an empty proposal", async function () {
            const start = await web3.eth.getBlockNumber();
            const proposal = await pTest.newProposal(MiniMeToken, pTest.ChildDelegation,
                constants.ZERO_BYTES32, 0, start, 5, QUORUM_SIMPLE);
            const deadline = +await proposal.methods.tabulationBlockEnd().call();
            assert.equal(deadline, start + 5 + 1);
            await time.advanceBlockTo(deadline);
            await expectRevert(proposal.methods.finalize().call(), "Tabulation not ended");
            const receipt = await proposal.methods.finalize().send({from: accounts[0], gas: 500000});
            assert.equal(receipt.blockNumber, deadline + 1);
            expectEvent(receipt, "FinalResult", {result: VOTE_REJECT});
        });
    });

    describe("signed ballots", function () {
        it("validates the committed signer, choice, chain and proposal domain", async function () {
            const start = await web3.eth.getBlockNumber();
            const create = () => pTest.newProposal(MiniMeToken, pTest.RootDelegation,
                constants.ZERO_BYTES32, tabulationBlockDelay, start, blockEndDelay, QUORUM_SIMPLE);
            const proposal = await create();
            const other = await create();
            const signer = accounts[2];
            const [ballot] = await publishBallots(proposal, VOTE_APPROVE, [signer]);
            const check = (instance, vote, position, signature) =>
                instance.methods.checkSignedVote(vote, position, [], signature).call();
            assert.equal(await check(proposal, VOTE_APPROVE, ballot.position, ballot.signature), signer);
            await expectRevert(check(proposal, VOTE_REJECT, ballot.position, ballot.signature), "Invalid proof");

            const root = await proposal.methods.signatures(ballot.position).call();
            await other.methods.voteSigned(root).send({from: accounts[0]});
            await expectRevert(check(other, VOTE_APPROVE, 0, ballot.signature), "Invalid proof");

            const otherChain = new BN(await proposal.methods.votingChainId().call()).addn(1).toString();
            const otherSignature = await signBallot(signer, voteTypedData(otherChain, proposal.options.address, VOTE_APPROVE));
            const digest = await proposal.methods.getVoteHash(VOTE_APPROVE).call();
            const otherRoot = new MerkleTree([voteLeafData(digest, signer, otherSignature)]).getHexRoot();
            await proposal.methods.voteSigned(otherRoot).send({from: accounts[0]});
            await expectRevert(check(proposal, VOTE_APPROVE, 1, otherSignature), "Invalid proof");
        });

        it("neutralizes both reveal orders including delegated weight and preserves direct votes", async function () {
            const proposal = await pTest.newProposal(MiniMeToken, pTest.RootDelegation,
                constants.ZERO_BYTES32, tabulationBlockDelay, await web3.eth.getBlockNumber(), blockEndDelay, QUORUM_SIMPLE);
            const [a, b, direct, nearer] = [accounts[2], accounts[7], accounts[5], accounts[6]];
            const approve = await publishBallots(proposal, VOTE_APPROVE, [a, b, direct, nearer]);
            const reject = await publishBallots(proposal, VOTE_REJECT, [a, b]);
            await proposal.methods.voteDirect(VOTE_REJECT).send({from: direct});
            const end = +await proposal.methods.voteBlockEnd().call();
            await time.advanceBlockTo(end + 1);
            const reveal = ballot => pTest.tabulateSigned(proposal, ballot);

            await reveal(approve[0]);
            await reveal(reject[1]);
            await pTest.tabulateDelegated(proposal, accounts[1]);
            await pTest.tabulateDelegated(proposal, nearer);
            await reveal(reject[0]);
            await reveal(approve[1]);
            await expectRevert(reveal(approve[2]), "Already voted directly");
            assert.equal(await proposal.methods.voteMap(direct).call(), VOTE_REJECT);
            assert.equal(await proposal.methods.voteMap(a).call(), '3');
            assert.equal(await proposal.methods.voteMap(b).call(), '3');
            const balance = new BN(await MiniMeToken.methods.balanceOfAt(a, end).call());
            assert.equal(await proposal.methods.results(3).call(), balance.muln(4).toString());
            assert.equal(await proposal.methods.results(VOTE_APPROVE).call(), '0');
            assert.equal(await proposal.methods.results(VOTE_REJECT).call(), '0');

            await reveal(approve[3]);
            assert.equal(await proposal.methods.results(3).call(), balance.muln(3).toString());
            assert.equal(await proposal.methods.results(VOTE_APPROVE).call(), balance.toString());
        });
    });

    describe("test qualified quorum reject", function() {
        var sigs = [];
        var testProposal;
        var blockStart;
        var voteBlockEnd;
        it("create proposal by factory", async function () {
            blockStart = await web3.eth.getBlockNumber();
            
            testProposal = await pTest.newProposal(
                MiniMeToken, 
                pTest.ChildDelegation, 
                "0xDA0", 
                tabulationBlockDelay, 
                blockStart, 
                blockEndDelay, 
                QUORUM_QUALIFIED
            );
        });

        it("include approve votes", async function () {
            sigs = await publishBallots(testProposal, VOTE_APPROVE, accounts.slice(0,5));
        });

        it("include reject votes", async function () {
            sigs = sigs.concat(await publishBallots(testProposal, VOTE_REJECT, accounts.slice(5)));
        });
        
        it("increases block number to vote block end", async function () {
            voteBlockEnd = await testProposal.methods.voteBlockEnd().call();
            await time.advanceBlockTo(+voteBlockEnd+1);
            assert(await web3.eth.getBlockNumber() > voteBlockEnd, "Wrong block number")
        }); 

        it("tabulates the votes", async function () { 
            await Promise.all(sigs.map((sig) => {
                return pTest.tabulateSigned(testProposal, sig);    
            }))
        });

        it("advances past the fixed tabulation deadline", async function () {
            await time.advanceBlockTo(+voteBlockEnd + tabulationBlockDelay + 1);
        });

        it("finalizes after tabulation end", async function (){
            receipt = await testProposal.methods.finalize().send({from: web3.eth.defaultAccount});
            expectEvent(receipt, "FinalResult", {result: VOTE_REJECT});
        });

        it("clear after finalization", async function () { 
            await testProposal.methods.clear().send({from: web3.eth.defaultAccount});
        }); 
    });

    describe("test simple quorum reject", function() {
        var sigs = [];
        var testProposal;
        var blockStart;
        var voteBlockEnd;
        it("create proposal by factory", async function () {
            blockStart = await web3.eth.getBlockNumber();
            
            testProposal = await pTest.newProposal(
                MiniMeToken, 
                pTest.ChildDelegation, 
                "0xDA0", 
                tabulationBlockDelay, 
                blockStart, 
                blockEndDelay, 
                QUORUM_SIMPLE
            );
        });

        it("include approve votes", async function () {
            sigs = await publishBallots(testProposal, VOTE_APPROVE, accounts.slice(0,5));
        });

        it("include reject votes", async function () {
            sigs = sigs.concat(await publishBallots(testProposal, VOTE_REJECT, accounts.slice(5)));
        });
        
        it("increases block number to vote block end", async function () {
            voteBlockEnd = await testProposal.methods.voteBlockEnd().call();
            await time.advanceBlockTo(+voteBlockEnd+1);
            assert(await web3.eth.getBlockNumber() > voteBlockEnd, "Wrong block number")
        }); 

        it("tabulates the votes", async function () { 
            await Promise.all(sigs.map((sig) => {
                return pTest.tabulateSigned(testProposal, sig);    
            }))
        });

        it("advances past the fixed tabulation deadline", async function () {
            await time.advanceBlockTo(+voteBlockEnd + tabulationBlockDelay + 1);
        });

        it("finalizes after tabulation end", async function (){
            receipt = await testProposal.methods.finalize().send({from: web3.eth.defaultAccount});
            expectEvent(receipt, "FinalResult", {result: VOTE_REJECT});
        });

        it("clear after finalization", async function () { 
            await testProposal.methods.clear().send({from: web3.eth.defaultAccount});
        }); 
    });

    describe("test simple quorum approve", function() {
        var sigs = [];
        var testProposal;
        var blockStart;
        var voteBlockEnd;
        it("create proposal by factory", async function () {
            blockStart = await web3.eth.getBlockNumber();
            testProposal = await pTest.newProposal(
                MiniMeToken, 
                pTest.ChildDelegation, 
                "0xDA0", 
                tabulationBlockDelay, 
                blockStart, 
                blockEndDelay, 
                QUORUM_SIMPLE
            );
        });

        it("include approve votes", async function () {
            sigs = await publishBallots(testProposal, VOTE_APPROVE, accounts.slice(0,6));
        });

        it("include reject votes", async function () {
            sigs = sigs.concat(await publishBallots(testProposal, VOTE_REJECT, accounts.slice(6)));
        });
        
        it("increases block number to vote block end", async function () {
            voteBlockEnd = await testProposal.methods.voteBlockEnd().call();
            await time.advanceBlockTo(+voteBlockEnd+1);
            assert(await web3.eth.getBlockNumber() > voteBlockEnd, "Wrong block number")
        }); 

        it("tabulates the votes", async function () { 
            await Promise.all(sigs.map((sig) => {
                return pTest.tabulateSigned(testProposal, sig);    
            }))
        });

        it("advances past the fixed tabulation deadline", async function () {
            await time.advanceBlockTo(+voteBlockEnd + tabulationBlockDelay + 1);
        });

        it("finalizes after tabulation end", async function (){
            receipt = await testProposal.methods.finalize().send({from: web3.eth.defaultAccount});
            expectEvent(receipt, "FinalResult", {result: VOTE_APPROVE});
        });

        it("clear after finalization", async function () { 
            await testProposal.methods.clear().send({from: web3.eth.defaultAccount});
        }); 
    });
    
    describe("test delegate precompute", function() {
        var sigs = [];
        var testProposal;
        var blockStart;
        var voteBlockEnd;
        it("create proposal by factory", async function () {
            blockStart = await web3.eth.getBlockNumber();
            testProposal = await pTest.newProposal(
                MiniMeToken,
                pTest.ChildDelegation, 
                "0xDA0", 
                tabulationBlockDelay, 
                blockStart,
                blockEndDelay,
                QUORUM_SIMPLE);
        });

        it("include direct vote", async function () { 
            
            let receipt = await testProposal.methods.voteDirect(VOTE_APPROVE).send({from: accounts[8]});

        });   

        it("increases block number to vote block end", async function () {
            voteBlockEnd = await testProposal.methods.voteBlockEnd().call();
            await time.advanceBlockTo(+voteBlockEnd+1);
            assert(await web3.eth.getBlockNumber() > voteBlockEnd, "Wrong block number")
        }); 

        it("should precompute delegate", async function () {
            let gasBefore = await testProposal.methods.tabulateDelegated(accounts[0], true).estimateGas();
            let call = testProposal.methods.precomputeDelegation(accounts[0],true);
            await call.send({from: accounts[0], gas: await call.estimateGas()+ 10000 });
            let gasAfter = await testProposal.methods.tabulateDelegated(accounts[0], true).estimateGas();
            assert.equal(await testProposal.methods.cachedDelegateOf(accounts[0]).call(),await testProposal.methods.delegateOf(accounts[0]).call(), "Rendered wrong delegate");
            assert(gasAfter < gasBefore, "Didn't reduced gas usage");
            await pTest.tabulateDelegated(testProposal, accounts[0]);
            
        });

        it("advances past the fixed tabulation deadline", async function () {
            await time.advanceBlockTo(+voteBlockEnd + tabulationBlockDelay + 1);
        });

        it("finalizes after tabulation end", async function (){
            receipt = await testProposal.methods.finalize().send({from: web3.eth.defaultAccount});
            expectEvent(receipt, "FinalResult", {result: VOTE_APPROVE});
        });

        it("clear after finalization", async function () { 
            await testProposal.methods.clear().send({from: web3.eth.defaultAccount});
        }); 
    })
    
})
