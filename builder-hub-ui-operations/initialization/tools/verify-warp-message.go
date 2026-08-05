package main

import (
	"encoding/hex"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/ava-labs/avalanchego/snow/validators"
	"github.com/ava-labs/avalanchego/utils/crypto/bls"
	"github.com/ava-labs/avalanchego/vms/platformvm/warp"
)

func decodeHex(value string) ([]byte, error) {
	return hex.DecodeString(strings.TrimPrefix(value, "0x"))
}

func main() {
	if len(os.Args) != 6 {
		fmt.Fprintln(
			os.Stderr,
			"usage: verify-warp-message <signed-message-hex> <compressed-public-key-hex> <weight> <total-weight> <network-id>",
		)
		os.Exit(2)
	}

	messageBytes, err := decodeHex(os.Args[1])
	if err != nil {
		panic(err)
	}
	publicKeyBytes, err := decodeHex(os.Args[2])
	if err != nil {
		panic(err)
	}
	weight, err := strconv.ParseUint(os.Args[3], 10, 64)
	if err != nil {
		panic(err)
	}
	totalWeight, err := strconv.ParseUint(os.Args[4], 10, 64)
	if err != nil {
		panic(err)
	}
	networkID, err := strconv.ParseUint(os.Args[5], 10, 32)
	if err != nil {
		panic(err)
	}

	message, err := warp.ParseMessage(messageBytes)
	if err != nil {
		panic(err)
	}
	publicKey, err := bls.PublicKeyFromCompressedBytes(publicKeyBytes)
	if err != nil {
		panic(err)
	}
	validatorSet := validators.WarpSet{
		Validators: []*validators.Warp{
			{
				PublicKey:      publicKey,
				PublicKeyBytes: bls.PublicKeyToUncompressedBytes(publicKey),
				Weight:         weight,
			},
		},
		TotalWeight: totalWeight,
	}
	if err := message.Signature.Verify(
		&message.UnsignedMessage,
		uint32(networkID),
		validatorSet,
		67,
		100,
	); err != nil {
		panic(err)
	}
	numSigners, err := message.Signature.NumSigners()
	if err != nil {
		panic(err)
	}

	fmt.Printf("signatureValid=true\n")
	fmt.Printf("messageID=%s\n", message.ID())
	fmt.Printf("networkID=%d\n", message.NetworkID)
	fmt.Printf("sourceChainID=%s\n", message.SourceChainID)
	fmt.Printf("signers=%d\n", numSigners)
	fmt.Printf("validatorWeight=%d\n", weight)
	fmt.Printf("totalWeight=%d\n", totalWeight)
}
